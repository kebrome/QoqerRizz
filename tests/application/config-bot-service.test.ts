import { describe, expect, it, vi } from "vitest";
import { ConfigBotService } from "../../src/application/config-bot-service.js";
import type { NotificationDispatcher } from "../../src/application/notification-dispatcher.js";
import type { PendingReplayService } from "../../src/application/pending-replay-service.js";
import { parseWorkerEnv } from "../../src/config/env.js";
import type {
  BusinessConnectionRepository,
  NotificationRepository,
  OwnerRecord,
  OwnerRepository
} from "../../src/ports/repositories.js";
import type { TelegramGateway } from "../../src/ports/telegram-gateway.js";

const testEnv = parseWorkerEnv({
  APP_ENV: "development",
  SYNTHETIC_DATA_ONLY: "true",
  DATABASE_URL: "postgresql://user:pass@localhost:5432/qoqer_rizz",
  CONFIG_BOT_TOKEN: "1001:tokenA",
  CONFIG_BOT_WEBHOOK_SECRET: "secret-a-at-least-16-chars",
  BUSINESS_BOT_TOKEN: "1002:tokenB",
  BUSINESS_BOT_WEBHOOK_SECRET: "secret-b-at-least-16-chars",
  BUSINESS_BOT_ID: "1002",
  AI_PROVIDER: "gemini",
  GEMINI_API_KEY: "test-synthetic-key"
});

const baseOwner: OwnerRecord = {
  id: "owner-1",
  telegramUserId: 555,
  username: "alice",
  displayName: "Alice",
  configChatId: 555,
  status: "ONBOARDING",
  onboardingStep: "CONSENT_PENDING",
  interactionStateJson: null,
  replyMode: "APPROVAL",
  defaultNewContactTone: "friendly and professional",
  burstWindowSec: 12,
  maxWaitSec: 45,
  autoPauseOnOwnerReplyMin: 30,
  urgentKeywords: [],
  consentVersion: null,
  consentedAt: null
};

function createDeps(ownerOverride?: Partial<OwnerRecord>) {
  const owner = { ...baseOwner, ...ownerOverride };

  const ownerRepo: OwnerRepository = {
    findById: vi.fn(async () => owner),
    findByTelegramUserId: vi.fn(async () => owner),
    isDeletedAccount: vi.fn(async () => false),
    upsertOnStartAtomically: vi.fn(async (input) => {
      input.buildNotification(owner);
      return {
        deduplicated: false,
        deletedTombstone: false,
        owner,
        notificationId: "notif-start"
      };
    }),
    reregisterDeletedOwnerAtomically: vi.fn(async () => ({
      deduplicated: false,
      owner,
      notificationId: "notif-rereg"
    })),
    completeConsentAndAdvanceAtomically: vi.fn(async () => ({
      deduplicated: false,
      notificationId: "notif-consent"
    })),
    completeOnboardingAndLinkAtomically: vi.fn(async () => ({
      deduplicated: false,
      linkedConnectionIds: ["tg-conn-1"],
      notificationId: "notif-onboarded"
    })),
    updateSettingsAtomically: vi.fn(async () => ({
      deduplicated: false,
      notificationId: "notif-settings"
    })),
    deleteOwnerDataAtomically: vi.fn(async () => ({
      deduplicated: false,
      deleted: true,
      receiptId: "rcpt-1",
      configChatId: 555
    }))
  };

  const connectionRepo: BusinessConnectionRepository = {
    findByTelegramConnectionId: vi.fn(async () => null),
    listByOwnerId: vi.fn(async () => []),
    setAssistantEnabledAtomically: vi.fn(async () => ({
      deduplicated: false,
      updated: true,
      notificationId: "notif-toggle"
    })),
    reactivatePendingConnectionAtomically: vi.fn(async () => ({
      deduplicated: false,
      reactivated: true,
      notificationId: "notif-reactivate"
    })),
    rejectPendingReactivationAtomically: vi.fn(async () => ({
      deduplicated: false,
      removed: true,
      notificationId: "notif-keep-disabled"
    })),
    acquireReplayLease: vi.fn(async () => true),
    releaseReplayLease: vi.fn(async () => undefined)
  };

  const notificationRepo = {
    countUncertainNotificationsForOwner: vi.fn(async () => 0)
  } as unknown as NotificationRepository;

  const notificationDispatcher = {
    dispatchNotification: vi.fn(async () => "SENT"),
    dispatchDeletionReceipt: vi.fn(async () => "SENT")
  } as unknown as NotificationDispatcher;

  const pendingReplayService = {
    replayForConnection: vi.fn(async () => ({
      replayedCount: 2,
      acquiredLease: true,
      lostLease: false
    }))
  } as unknown as PendingReplayService;

  const telegramGateway: TelegramGateway = {
    sendBusinessMessage: vi.fn(async () => ({
      ok: true as const,
      telegramMessageId: 1,
      sentAtUnix: 1700000000
    })),
    sendConfigMessage: vi.fn(async () => ({
      ok: true as const,
      telegramMessageId: 2,
      sentAtUnix: 1700000000
    })),
    editConfigMessage: vi.fn(async () => ({
      ok: true as const,
      telegramMessageId: 3,
      sentAtUnix: 1700000000
    })),
    answerCallbackQuery: vi.fn(async () => ({ ok: true as const }))
  };

  const waitUntil = vi.fn();

  const service = new ConfigBotService({
    env: testEnv,
    ownerRepo,
    connectionRepo,
    notificationRepo,
    notificationDispatcher,
    pendingReplayService,
    telegramGateway,
    waitUntil
  });

  return {
    service,
    ownerRepo,
    connectionRepo,
    notificationDispatcher,
    pendingReplayService,
    telegramGateway,
    waitUntil
  };
}

describe("ConfigBotService", () => {
  it("handles /start for new owner and schedules durable consent notification", async () => {
    const { service, ownerRepo, notificationDispatcher, waitUntil } = createDeps();

    await service.handleUpdate({
      update_id: 1,
      message: {
        message_id: 10,
        from: { id: 555, is_bot: false, first_name: "Alice" },
        chat: { id: 555, type: "private" },
        date: 1700000000,
        text: "/start"
      }
    });

    expect(ownerRepo.upsertOnStartAtomically).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(notificationDispatcher.dispatchNotification).toHaveBeenCalledWith(
      "notif-start"
    );
  });

  it("shows re-register prompt instead of auto-activating when deleted_accounts tombstone exists", async () => {
    const { service, ownerRepo, telegramGateway } = createDeps();
    vi.mocked(ownerRepo.upsertOnStartAtomically).mockResolvedValueOnce({
      deduplicated: false,
      deletedTombstone: true,
      owner: null,
      notificationId: null
    });

    await service.handleUpdate({
      update_id: 2,
      message: {
        message_id: 11,
        from: { id: 555, is_bot: false, first_name: "Alice" },
        chat: { id: 555, type: "private" },
        date: 1700000001,
        text: "/start"
      }
    });

    expect(telegramGateway.sendConfigMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 555,
        text: expect.stringContaining("deleted")
      })
    );
  });

  it("completes onboarding on tone preset callback, links connections, and triggers replay", async () => {
    const {
      service,
      ownerRepo,
      pendingReplayService,
      telegramGateway,
      waitUntil
    } = createDeps({ onboardingStep: "TONE_SETUP" });

    await service.handleUpdate({
      update_id: 3,
      callback_query: {
        id: "cb-1",
        from: { id: 555, is_bot: false, first_name: "Alice" },
        message: {
          message_id: 12,
          chat: { id: 555, type: "private" },
          date: 1700000002
        },
        chat_instance: "inst-1",
        data: "tone:preset:friendly"
      }
    });

    expect(telegramGateway.answerCallbackQuery).toHaveBeenCalledWith({
      callbackQueryId: "cb-1"
    });
    expect(ownerRepo.completeOnboardingAndLinkAtomically).toHaveBeenCalledTimes(1);
    expect(pendingReplayService.replayForConnection).toHaveBeenCalledWith({
      telegramConnectionId: "tg-conn-1",
      businessBotId: 1002
    });
    expect(waitUntil).toHaveBeenCalledTimes(2);
  });

  it("rejects inline or non-private callback_query updates", async () => {
    const { service, ownerRepo, telegramGateway } = createDeps({
      status: "ACTIVE"
    });

    await service.handleUpdate({
      update_id: 4,
      callback_query: {
        id: "cb-inline",
        from: { id: 555, is_bot: false, first_name: "Alice" },
        inline_message_id: "inline-123",
        chat_instance: "inst-2",
        data: "delete:confirm"
      }
    });

    expect(telegramGateway.answerCallbackQuery).toHaveBeenCalledWith(
      expect.objectContaining({
        callbackQueryId: "cb-inline",
        showAlert: true
      })
    );
    expect(ownerRepo.deleteOwnerDataAtomically).not.toHaveBeenCalled();
  });

  it("dispatches durable deletion_receipt after delete:confirm commits", async () => {
    const { service, ownerRepo, notificationDispatcher, waitUntil } = createDeps({
      status: "ACTIVE",
      onboardingStep: "COMPLETED"
    });

    await service.handleUpdate({
      update_id: 5,
      callback_query: {
        id: "cb-del",
        from: { id: 555, is_bot: false, first_name: "Alice" },
        message: {
          message_id: 20,
          chat: { id: 555, type: "private" },
          date: 1700000005
        },
        chat_instance: "inst-1",
        data: "delete:confirm"
      }
    });

    expect(ownerRepo.deleteOwnerDataAtomically).toHaveBeenCalledWith({
      updateId: 5,
      ownerId: "owner-1"
    });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(notificationDispatcher.dispatchDeletionReceipt).toHaveBeenCalledWith(
      "rcpt-1"
    );
  });

  it("handles conn:reactivate callback for tombstoned connection", async () => {
    const { service, connectionRepo, notificationDispatcher } = createDeps({
      status: "ACTIVE",
      onboardingStep: "COMPLETED"
    });

    await service.handleUpdate({
      update_id: 6,
      callback_query: {
        id: "cb-react",
        from: { id: 555, is_bot: false, first_name: "Alice" },
        message: {
          message_id: 25,
          chat: { id: 555, type: "private" },
          date: 1700000010
        },
        chat_instance: "inst-1",
        data: "conn:reactivate:tg-conn-9"
      }
    });

    expect(
      connectionRepo.reactivatePendingConnectionAtomically
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        updateId: 6,
        ownerId: "owner-1",
        telegramConnectionId: "tg-conn-9"
      })
    );
    expect(notificationDispatcher.dispatchNotification).toHaveBeenCalledWith(
      "notif-reactivate"
    );
  });

  it("builds /start notification from authoritative in-transaction owner state (no TOCTOU)", async () => {
    const { service, ownerRepo } = createDeps({
      status: "ONBOARDING",
      onboardingStep: "CONSENT_PENDING"
    });
    const capturedTexts: string[] = [];

    // Simulate concurrent consent acceptance advancing step to TONE_SETUP inside transaction
    vi.mocked(ownerRepo.upsertOnStartAtomically).mockImplementationOnce(
      async (input) => {
        const authoritativeOwner: OwnerRecord = {
          ...baseOwner,
          onboardingStep: "TONE_SETUP"
        };
        const built = input.buildNotification(authoritativeOwner);
        capturedTexts.push(String(built.payloadJson.text ?? ""));
        return {
          deduplicated: false,
          deletedTombstone: false,
          owner: authoritativeOwner,
          notificationId: "notif-start-fresh"
        };
      }
    );

    await service.handleUpdate({
      update_id: 7,
      message: {
        message_id: 30,
        from: { id: 555, is_bot: false, first_name: "Alice" },
        chat: { id: 555, type: "private" },
        date: 1700000015,
        text: "/start"
      }
    });

    expect(ownerRepo.findByTelegramUserId).not.toHaveBeenCalled();
    expect(capturedTexts[0]).toContain("Your Default Style");
  });

  it("deletes pending_connection_reactivations immediately on conn:keep_disabled", async () => {
    const { service, connectionRepo, notificationDispatcher } = createDeps({
      status: "ACTIVE",
      onboardingStep: "COMPLETED"
    });

    await service.handleUpdate({
      update_id: 8,
      callback_query: {
        id: "cb-keep",
        from: { id: 555, is_bot: false, first_name: "Alice" },
        message: {
          message_id: 31,
          chat: { id: 555, type: "private" },
          date: 1700000020
        },
        chat_instance: "inst-1",
        data: "conn:keep_disabled:tg-conn-9"
      }
    });

    expect(
      connectionRepo.rejectPendingReactivationAtomically
    ).toHaveBeenCalledWith(
      expect.objectContaining({
        updateId: 8,
        ownerId: "owner-1",
        telegramConnectionId: "tg-conn-9"
      })
    );
    expect(notificationDispatcher.dispatchNotification).toHaveBeenCalledWith(
      "notif-keep-disabled"
    );
  });
});
