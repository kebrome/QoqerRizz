import { describe, expect, it, vi } from "vitest";
import { DraftSendService } from "../../src/application/draft-send-service.js";
import type { NotificationDispatcher } from "../../src/application/notification-dispatcher.js";
import type { DraftSendRepository } from "../../src/ports/repositories.js";
import type { TelegramGateway } from "../../src/ports/telegram-gateway.js";

function createMockDraftSendRepo(): DraftSendRepository {
  return {
    authorizeDraftSendAtomically: vi.fn(async () => ({
      outcome: "AUTHORIZED" as const,
      draft: {
        id: "draft-1",
        ownerId: "owner-1",
        contactId: "contact-1",
        businessConnectionId: "conn-uuid-1",
        telegramConnectionId: "tg-conn-1",
        contactTelegramChatId: 777,
        draftText: "Hi there!",
        replyToTelegramMsgId: 10,
        attemptCount: 1
      }
    })),
    markDraftSentAtomically: vi.fn(async () => true),
    handleDraft429Atomically: vi.fn(async () => ({ markedPermanent: false })),
    handleDraftPermanentFailureAtomically: vi.fn(async () => ({
      notificationId: "notif-24h"
    })),
    handleDraftUncertainAtomically: vi.fn(async () => true),
    reactivateDueRetryAtomically: vi.fn(async () => ({ reactivated: true })),
    findDueWaitingRetries: vi.fn(async () => [
      { outboxEventId: "outbox-1", draftId: "draft-1" }
    ]),
    recoverExpiredSendingDrafts: vi.fn(async () => 1)
  };
}

function createMockGateway(): TelegramGateway {
  return {
    sendBusinessMessage: vi.fn(async () => ({
      ok: true as const,
      telegramMessageId: 500,
      sentAtUnix: 1700000100
    })),
    sendConfigMessage: vi.fn(async () => ({
      ok: true as const,
      telegramMessageId: 20,
      sentAtUnix: 1700000100
    })),
    editConfigMessage: vi.fn(async () => ({
      ok: true as const,
      telegramMessageId: 21,
      sentAtUnix: 1700000100
    })),
    answerCallbackQuery: vi.fn(async () => ({ ok: true as const }))
  };
}

describe("DraftSendService", () => {
  it("never cancels or sends when another worker holds an active lease", async () => {
    const repo = createMockDraftSendRepo();
    vi.mocked(repo.authorizeDraftSendAtomically).mockResolvedValueOnce({
      outcome: "ACTIVE_LEASE_CONTENTION"
    });
    const gateway = createMockGateway();

    const service = new DraftSendService(repo, gateway);
    const res = await service.executeAuthorizedDraftSend({
      outboxEventId: "outbox-1",
      outboxLeaseToken: "lease-1",
      draftId: "draft-1"
    });

    expect(res).toBe("ACTIVE_LEASE_CONTENTION");
    expect(gateway.sendBusinessMessage).not.toHaveBeenCalled();
  });

  it("cancels expired 24h draft without calling Telegram and dispatches owner notification", async () => {
    const repo = createMockDraftSendRepo();
    vi.mocked(repo.authorizeDraftSendAtomically).mockResolvedValueOnce({
      outcome: "CANCELLED_INELIGIBLE",
      cancelNotificationId: "notif-expired"
    });
    const gateway = createMockGateway();
    const notifDispatcher = {
      dispatchNotification: vi.fn(async () => "SENT")
    } as unknown as NotificationDispatcher;

    const service = new DraftSendService(repo, gateway, notifDispatcher);
    const res = await service.executeAuthorizedDraftSend({
      outboxEventId: "outbox-1",
      outboxLeaseToken: "lease-1",
      draftId: "draft-1"
    });

    expect(res).toBe("CANCELLED_INELIGIBLE");
    expect(gateway.sendBusinessMessage).not.toHaveBeenCalled();
    expect(notifDispatcher.dispatchNotification).toHaveBeenCalledWith(
      "notif-expired"
    );
  });

  it("handles 429 retry_after, permanent 24h rejections, and 5xx DELIVERY_UNKNOWN safely", async () => {
    const repo = createMockDraftSendRepo();
    const gateway = createMockGateway();
    const notifDispatcher = {
      dispatchNotification: vi.fn(async () => "SENT")
    } as unknown as NotificationDispatcher;
    const service = new DraftSendService(repo, gateway, notifDispatcher);

    // 429
    vi.mocked(gateway.sendBusinessMessage).mockResolvedValueOnce({
      ok: false,
      classification: {
        kind: "RETRYABLE_429",
        retryAfterSec: 15,
        description: "Too Many Requests"
      }
    });
    expect(
      await service.executeAuthorizedDraftSend({
        outboxEventId: "outbox-1",
        outboxLeaseToken: "lease-1",
        draftId: "draft-1"
      })
    ).toBe("RETRY_WAITING");

    // 24h window rejection
    vi.mocked(gateway.sendBusinessMessage).mockResolvedValueOnce({
      ok: false,
      classification: {
        kind: "PERMANENT_24H_WINDOW",
        errorCode: 400,
        description: "Bad Request: BUSINESS_PEER_INVALID"
      }
    });
    expect(
      await service.executeAuthorizedDraftSend({
        outboxEventId: "outbox-1",
        outboxLeaseToken: "lease-1",
        draftId: "draft-1"
      })
    ).toBe("FAILED_PERMANENT");
    expect(notifDispatcher.dispatchNotification).toHaveBeenCalledWith(
      "notif-24h"
    );

    // 5xx -> DELIVERY_UNKNOWN
    vi.mocked(gateway.sendBusinessMessage).mockResolvedValueOnce({
      ok: false,
      classification: { kind: "DELIVERY_UNKNOWN", reason: "ambiguous_http_504" }
    });
    expect(
      await service.executeAuthorizedDraftSend({
        outboxEventId: "outbox-1",
        outboxLeaseToken: "lease-1",
        draftId: "draft-1"
      })
    ).toBe("DELIVERY_UNKNOWN");
  });

  it("reactivates due WAITING_RETRY drafts and recovers expired SENDING drafts on Cron sweep", async () => {
    const repo = createMockDraftSendRepo();
    const gateway = createMockGateway();
    const service = new DraftSendService(repo, gateway);

    const summary = await service.runDraftRecoverySweep();
    expect(summary).toEqual({
      recoveredSending: 1,
      reactivatedRetries: 1
    });
  });
});
