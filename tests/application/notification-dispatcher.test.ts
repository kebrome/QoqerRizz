import { describe, expect, it, vi } from "vitest";
import {
  DELETION_CONFIRMATION_TEXT,
  NotificationDispatcher
} from "../../src/application/notification-dispatcher.js";
import type {
  ConfigNotificationRecord,
  DeletionReceiptRecord,
  NotificationRepository
} from "../../src/ports/repositories.js";
import type { TelegramGateway } from "../../src/ports/telegram-gateway.js";

function createMockNotifRepo(): NotificationRepository {
  return {
    enqueue: vi.fn(async () => "notif-1"),
    claimNotificationForSend: vi.fn(async (id, leaseToken) => ({
      id,
      ownerId: "owner-1",
      chatId: 555,
      idempotencyKey: "cfg:1:START",
      kind: "SEND_MESSAGE" as const,
      targetTelegramMessageId: null,
      payloadJson: { text: "Hello" },
      status: "SENDING" as const,
      attempts: 0,
      leaseToken,
      leaseUntil: new Date(Date.now() + 30_000)
    })),
    markNotificationSent: vi.fn(async () => true),
    markNotificationRetryable429: vi.fn(async () => ({ markedPermanent: false })),
    markNotificationPermanentFailure: vi.fn(async () => true),
    markNotificationUncertain: vi.fn(async () => true),
    findPendingNotifications: vi.fn(async () => []),
    recoverExpiredSendingNotifications: vi.fn(async () => 2),
    countUncertainNotificationsForOwner: vi.fn(async () => 0),
    claimDeletionReceiptForSend: vi.fn(async (id, leaseToken) => ({
      id,
      configChatId: 555,
      status: "SENDING" as const,
      attempts: 0,
      leaseToken,
      leaseUntil: new Date(Date.now() + 30_000)
    })),
    markDeletionReceiptSent: vi.fn(async () => true),
    markDeletionReceiptRetryable429: vi.fn(async () => ({
      markedPermanent: false
    })),
    markDeletionReceiptPermanentFailure: vi.fn(async () => true),
    markDeletionReceiptUncertain: vi.fn(async () => true),
    findPendingDeletionReceipts: vi.fn(async () => []),
    recoverExpiredSendingReceipts: vi.fn(async () => 1),
    purgeExpiredDeletionReceipts: vi.fn(async () => 1)
  };
}

function createMockGateway(): TelegramGateway {
  return {
    sendBusinessMessage: vi.fn(async () => ({
      ok: true as const,
      telegramMessageId: 10,
      sentAtUnix: 1700000000
    })),
    sendConfigMessage: vi.fn(async () => ({
      ok: true as const,
      telegramMessageId: 20,
      sentAtUnix: 1700000000
    })),
    editConfigMessage: vi.fn(async () => ({
      ok: true as const,
      telegramMessageId: 21,
      sentAtUnix: 1700000000
    })),
    answerCallbackQuery: vi.fn(async () => ({ ok: true as const }))
  };
}

describe("NotificationDispatcher", () => {
  it("marks notification DELIVERY_UNKNOWN on ambiguous HTTP 5xx without retrying", async () => {
    const repo = createMockNotifRepo();
    const gateway = createMockGateway();
    vi.mocked(gateway.sendConfigMessage).mockResolvedValueOnce({
      ok: false,
      classification: { kind: "DELIVERY_UNKNOWN", reason: "ambiguous_http_502" }
    });

    const dispatcher = new NotificationDispatcher(repo, gateway);
    const outcome = await dispatcher.dispatchNotification("notif-1");

    expect(outcome).toBe("DELIVERY_UNKNOWN");
    expect(repo.markNotificationUncertain).toHaveBeenCalledTimes(1);
    expect(repo.markNotificationRetryable429).not.toHaveBeenCalled();
  });

  it("retries 429 with retry_after and marks SENT on EDIT_MESSAGE 'message is not modified'", async () => {
    const repo = createMockNotifRepo();
    const gateway = createMockGateway();

    vi.mocked(gateway.sendConfigMessage).mockResolvedValueOnce({
      ok: false,
      classification: {
        kind: "RETRYABLE_429",
        retryAfterSec: 12,
        description: "Too Many Requests"
      }
    });

    const dispatcher = new NotificationDispatcher(repo, gateway);
    expect(await dispatcher.dispatchNotification("notif-1")).toBe("FAILED_RETRYABLE");
    expect(repo.markNotificationRetryable429).toHaveBeenCalledWith(
      "notif-1",
      expect.any(String),
      12,
      10,
      "Too Many Requests"
    );

    vi.mocked(repo.claimNotificationForSend).mockResolvedValueOnce({
      id: "notif-2",
      ownerId: "owner-1",
      chatId: 555,
      idempotencyKey: "cfg:2:EDIT",
      kind: "EDIT_MESSAGE",
      targetTelegramMessageId: 99,
      payloadJson: { text: "Same text" },
      status: "SENDING",
      attempts: 0,
      leaseToken: "lease-2",
      leaseUntil: new Date(Date.now() + 30_000)
    } as ConfigNotificationRecord);

    vi.mocked(gateway.editConfigMessage).mockResolvedValueOnce({
      ok: false,
      classification: {
        kind: "NOT_MODIFIED",
        description: "Bad Request: message is not modified"
      }
    });

    expect(await dispatcher.dispatchNotification("notif-2")).toBe("SENT");
    expect(repo.markNotificationSent).toHaveBeenCalledWith(
      "notif-2",
      expect.any(String),
      99
    );
  });

  it("dispatches deletion_receipts with disconnect instructions and handles DELIVERY_UNKNOWN", async () => {
    const repo = createMockNotifRepo();
    const gateway = createMockGateway();

    const dispatcher = new NotificationDispatcher(repo, gateway);
    expect(await dispatcher.dispatchDeletionReceipt("rcpt-1")).toBe("SENT");
    expect(gateway.sendConfigMessage).toHaveBeenCalledWith({
      chatId: 555,
      text: DELETION_CONFIRMATION_TEXT
    });

    vi.mocked(repo.claimDeletionReceiptForSend).mockResolvedValueOnce({
      id: "rcpt-2",
      configChatId: 555,
      status: "SENDING",
      attempts: 0,
      leaseToken: "lease-r2",
      leaseUntil: new Date(Date.now() + 30_000)
    } as DeletionReceiptRecord);

    vi.mocked(gateway.sendConfigMessage).mockResolvedValueOnce({
      ok: false,
      classification: { kind: "DELIVERY_UNKNOWN", reason: "network_timeout" }
    });

    expect(await dispatcher.dispatchDeletionReceipt("rcpt-2")).toBe(
      "DELIVERY_UNKNOWN"
    );
    expect(repo.markDeletionReceiptUncertain).toHaveBeenCalledTimes(1);
  });

  it("recovers expired SENDING notifications and receipts during Cron sweep", async () => {
    const repo = createMockNotifRepo();
    const gateway = createMockGateway();
    const dispatcher = new NotificationDispatcher(repo, gateway);

    const summary = await dispatcher.runNotificationCronSweep();
    expect(summary.recoveredSendingNotifications).toBe(2);
    expect(summary.recoveredSendingReceipts).toBe(1);
    expect(summary.purgedReceipts).toBe(1);
  });
});
