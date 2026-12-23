import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { BurstReadyHandler } from "../../src/application/burst-ready-handler.js";
import { ConfigBotService } from "../../src/application/config-bot-service.js";
import { NotificationDispatcher } from "../../src/application/notification-dispatcher.js";
import type { PendingReplayService } from "../../src/application/pending-replay-service.js";
import { parseWorkerEnv } from "../../src/config/env.js";
import {
  ChatBurstCoordinator,
  type BurstAlarmAdapter,
  type BurstSqlAdapter,
  type BurstStateRow
} from "../../src/durable-objects/chat-burst-do.js";
import type {
  BusinessConnectionRepository,
  BurstRepository,
  DraftGenerationRepository,
  NotificationRepository,
  OwnerRecord,
  OwnerRepository
} from "../../src/ports/repositories.js";
import type { TelegramGateway } from "../../src/ports/telegram-gateway.js";

const testEnv = parseWorkerEnv({
  APP_ENV: "staging",
  SYNTHETIC_DATA_ONLY: "true",
  DATABASE_URL: "postgresql://user:pass@localhost:5432/qoqer_rizz_staging",
  CONFIG_BOT_TOKEN: "1001:tokenA",
  CONFIG_BOT_WEBHOOK_SECRET: "secret-a-at-least-16-chars",
  BUSINESS_BOT_TOKEN: "1002:tokenB",
  BUSINESS_BOT_WEBHOOK_SECRET: "secret-b-at-least-16-chars",
  BUSINESS_BOT_ID: "1002",
  AI_PROVIDER: "gemini",
  GEMINI_API_KEY: "test-synthetic-key"
});

const activeOwner: OwnerRecord = {
  id: "owner-1",
  telegramUserId: 555,
  username: "alice",
  displayName: "Alice",
  configChatId: 555,
  status: "ACTIVE",
  onboardingStep: "COMPLETED",
  interactionStateJson: null,
  replyMode: "APPROVAL",
  defaultNewContactTone: "friendly and professional",
  burstWindowSec: 12,
  maxWaitSec: 45,
  autoPauseOnOwnerReplyMin: 30,
  urgentKeywords: [],
  consentVersion: "v1-synthetic-dev",
  consentedAt: new Date(1000)
};

function makeConfigBot(ownerOverride?: Partial<OwnerRecord>) {
  let currentOwner = { ...activeOwner, ...ownerOverride };
  const pendingWaitUntil: Promise<unknown>[] = [];
  const outboxQueue = { send: vi.fn(async () => {}) };

  const ownerRepo: OwnerRepository = {
    findById: vi.fn(async () => currentOwner),
    findByTelegramUserId: vi.fn(async (tgId) =>
      tgId === currentOwner.telegramUserId ? currentOwner : null
    ),
    isDeletedAccount: vi.fn(async () => false),
    upsertOnStartAtomically: vi.fn(),
    completeConsentAndAdvanceAtomically: vi.fn(),
    completeOnboardingAndLinkAtomically: vi.fn(),
    updateSettingsAtomically: vi.fn(async (input) => {
      if (input.patch.interactionStateJson !== undefined) {
        currentOwner = {
          ...currentOwner,
          interactionStateJson: input.patch.interactionStateJson
        };
      }
      return { deduplicated: false, notificationId: "notif-1" };
    }),
    deleteOwnerDataAtomically: vi.fn(),
    reregisterDeletedOwnerAtomically: vi.fn()
  };

  const draftGenerationRepo: DraftGenerationRepository = {
    commitBurstDraftAtomically: vi.fn(),
    approveDraftAtomically: vi.fn(async () => ({
      outcome: "APPROVED" as const,
      outboxEventId: "outbox-1",
      notificationId: "notif-approve"
    })),
    editAndApproveDraftAtomically: vi.fn(async () => ({
      outcome: "APPROVED" as const,
      outboxEventId: "outbox-edit-1",
      notificationId: "notif-edit"
    })),
    rejectDraftAtomically: vi.fn(async () => ({
      outcome: "REJECTED" as const,
      notificationId: "notif-reject"
    }))
  };

  const telegramGateway: TelegramGateway = {
    sendConfigMessage: vi.fn(async () => ({ ok: true as const, telegramMessageId: 1, sentAtUnix: 100 })),
    editConfigMessage: vi.fn(async () => ({ ok: true as const, telegramMessageId: 1, sentAtUnix: 100 })),
    answerCallbackQuery: vi.fn(async () => ({ ok: true as const })),
    sendBusinessMessage: vi.fn()
  };

  const notificationDispatcher = {
    dispatchNotification: vi.fn(async () => {})
  } as unknown as NotificationDispatcher;

  const service = new ConfigBotService({
    env: testEnv,
    ownerRepo,
    connectionRepo: {
      listByOwnerId: vi.fn(async () => [
        {
          id: "conn-1",
          ownerId: "owner-1",
          telegramUserId: 555,
          telegramConnectionId: "tg-conn-1",
          userChatId: 555,
          status: "ACTIVE",
          isEnabled: true,
          assistantEnabled: true,
          label: null,
          rightsJson: {
            canReply: true,
            canReadMessages: true,
            canDeleteSentMessages: false,
            canDeleteAllMessages: false
          },
          lastConnectionUpdateId: 1
        }
      ])
    } as unknown as BusinessConnectionRepository,
    notificationRepo: {} as NotificationRepository,
    notificationDispatcher,
    pendingReplayService: {} as PendingReplayService,
    telegramGateway,
    draftGenerationRepo,
    outboxQueue,
    waitUntil: (p) => {
      pendingWaitUntil.push(p);
    }
  });

  return {
    service,
    ownerRepo,
    draftGenerationRepo,
    telegramGateway,
    outboxQueue,
    notificationDispatcher,
    flushWaitUntil: () => Promise.all(pendingWaitUntil)
  };
}

function makeCallbackUpdate(updateId: number, data: string, fromId = 555, chatId = 555) {
  return {
    update_id: updateId,
    callback_query: {
      id: `cq-${updateId}`,
      chat_instance: "inst-1",
      from: { id: fromId, is_bot: false, first_name: "Alice" },
      message: {
        message_id: 10,
        date: 1_700_000_000,
        chat: { id: chatId, type: "private" as const }
      },
      data
    }
  };
}

describe("Staging blockers (Blocker 1, 2, 3)", () => {
  it("1. valid owner approves a pending draft, acknowledges callback, and queues exactly one SEND_DRAFT", async () => {
    const ctx = makeConfigBot();
    await ctx.service.handleUpdate(makeCallbackUpdate(1001, "draft:approve:draft-1"));
    await ctx.flushWaitUntil();

    expect(ctx.telegramGateway.answerCallbackQuery).toHaveBeenCalledWith({
      callbackQueryId: "cq-1001"
    });
    expect(ctx.draftGenerationRepo.approveDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        updateId: 1001,
        ownerId: "owner-1",
        draftId: "draft-1"
      })
    );
    expect(ctx.outboxQueue.send).toHaveBeenCalledTimes(1);
    expect(ctx.outboxQueue.send).toHaveBeenCalledWith({ outboxEventId: "outbox-1" });
    expect(ctx.notificationDispatcher.dispatchNotification).toHaveBeenCalledWith("notif-approve");
  });

  it("2. another Telegram user cannot approve, edit, or reject that draft", async () => {
    const ctx = makeConfigBot();
    await ctx.service.handleUpdate(
      makeCallbackUpdate(1002, "draft:approve:draft-1", 999, 999)
    );
    await ctx.service.handleUpdate(
      makeCallbackUpdate(1003, "draft:edit:draft-1", 999, 999)
    );
    await ctx.service.handleUpdate(
      makeCallbackUpdate(1004, "draft:reject:draft-1", 999, 999)
    );
    await ctx.flushWaitUntil();

    expect(ctx.draftGenerationRepo.approveDraftAtomically).not.toHaveBeenCalled();
    expect(ctx.draftGenerationRepo.rejectDraftAtomically).not.toHaveBeenCalled();
    expect(ctx.outboxQueue.send).not.toHaveBeenCalled();
  });

  it("3. rejected drafts call rejectDraftAtomically and never queue SEND_DRAFT", async () => {
    const ctx = makeConfigBot();
    await ctx.service.handleUpdate(makeCallbackUpdate(1005, "draft:reject:draft-1"));
    await ctx.flushWaitUntil();

    expect(ctx.draftGenerationRepo.rejectDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: "owner-1",
        draftId: "draft-1",
        sourceKey: "draft:draft-1:rejected"
      })
    );
    expect(ctx.outboxQueue.send).not.toHaveBeenCalled();
    expect(ctx.notificationDispatcher.dispatchNotification).toHaveBeenCalledWith("notif-reject");
  });

  it("4. editing prompts for replacement text and queues editAndApproveDraftAtomically with replacement text", async () => {
    const ctx = makeConfigBot();
    await ctx.service.handleUpdate(makeCallbackUpdate(1006, "draft:edit:draft-1"));
    await ctx.flushWaitUntil();

    expect(ctx.ownerRepo.updateSettingsAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        patch: {
          interactionStateJson: expect.objectContaining({
            awaiting: "EDIT_DRAFT",
            draftId: "draft-1"
          })
        }
      })
    );

    await ctx.service.handleUpdate({
      update_id: 1007,
      message: {
        message_id: 20,
        date: 1_700_000_005,
        chat: { id: 555, type: "private" },
        from: { id: 555, is_bot: false, first_name: "Alice" },
        text: "actually let's grab coffee at 5?"
      }
    });
    await ctx.flushWaitUntil();

    expect(ctx.draftGenerationRepo.editAndApproveDraftAtomically).toHaveBeenCalledWith(
      expect.objectContaining({
        ownerId: "owner-1",
        draftId: "draft-1",
        editedText: "actually let's grab coffee at 5?"
      })
    );
    expect(ctx.outboxQueue.send).toHaveBeenCalledWith({ outboxEventId: "outbox-edit-1" });
  });

  it("5. invalid (whitespace) or expired edit sessions cannot change drafts", async () => {
    // Expired edit session
    const expiredCtx = makeConfigBot({
      interactionStateJson: {
        awaiting: "EDIT_DRAFT",
        draftId: "draft-1",
        expiresAtIso: new Date(Date.now() - 60_000).toISOString()
      }
    });
    await expiredCtx.service.handleUpdate({
      update_id: 1008,
      message: {
        message_id: 21,
        date: 1_700_000_010,
        chat: { id: 555, type: "private" },
        from: { id: 555, is_bot: false, first_name: "Alice" },
        text: "too late"
      }
    });
    expect(expiredCtx.draftGenerationRepo.editAndApproveDraftAtomically).not.toHaveBeenCalled();

    // Whitespace-only input
    const activeEditCtx = makeConfigBot({
      interactionStateJson: {
        awaiting: "EDIT_DRAFT",
        draftId: "draft-1",
        expiresAtIso: new Date(Date.now() + 60_000).toISOString()
      }
    });
    await activeEditCtx.service.handleUpdate({
      update_id: 1009,
      message: {
        message_id: 22,
        date: 1_700_000_011,
        chat: { id: 555, type: "private" },
        from: { id: 555, is_bot: false, first_name: "Alice" },
        text: "    "
      }
    });
    expect(activeEditCtx.draftGenerationRepo.editAndApproveDraftAtomically).not.toHaveBeenCalled();
  });

  it("6. duplicate approval callbacks return DEDUPLICATED and do not create duplicate sends", async () => {
    const ctx = makeConfigBot();
    vi.mocked(ctx.draftGenerationRepo.approveDraftAtomically).mockResolvedValueOnce({
      outcome: "DEDUPLICATED"
    });

    await ctx.service.handleUpdate(makeCallbackUpdate(1010, "draft:approve:draft-1"));
    await ctx.flushWaitUntil();

    expect(ctx.outboxQueue.send).not.toHaveBeenCalled();
    expect(ctx.notificationDispatcher.dispatchNotification).not.toHaveBeenCalled();
  });

  it("7 & 8. ChatBurstCoordinator immediately dispatches notificationId after commit and tolerates dispatch failure", async () => {
    let state: BurstStateRow | null = {
      id: 1,
      status: "PENDING_BURST",
      terminal_reason: null,
      generation: 1,
      burst_started_at_ms: 1000,
      scheduled_reply_at_ms: 13_000,
      max_wait_at_ms: 46_000,
      is_urgent: 0,
      owner_id: "owner-1",
      business_connection_id: "conn-1",
      contact_id: "contact-1",
      updated_at_ms: 1000
    };
    const sql: BurstSqlAdapter = {
      transaction: (fn) => fn(),
      exec: <T extends Record<string, unknown>>(query: string) => {
        if (query.includes("SELECT * FROM burst_state")) {
          return { toArray: () => (state ? [state as unknown as T] : []), rowsWritten: 0 };
        }
        if (query.includes("SET status = 'PROCESSING'")) {
          state = { ...state!, status: "PROCESSING" };
          return { toArray: () => [] as T[], rowsWritten: 1 };
        }
        if (query.includes("SET status = 'IDLE'")) {
          state = { ...state!, status: "IDLE" };
          return { toArray: () => [] as T[], rowsWritten: 1 };
        }
        return { toArray: () => [] as T[], rowsWritten: 0 };
      }
    };
    const alarm: BurstAlarmAdapter = {
      getAlarm: async () => 13_000,
      setAlarm: async () => {},
      deleteAlarm: async () => {}
    };
    const burstRepo = {
      claimForProcessing: vi.fn(async () => ({
        outcome: "CLAIMED" as const,
        burstId: "burst-1",
        generation: 1,
        leaseToken: "lease-1",
        leaseUntil: new Date(60_000),
        burstStartedAt: new Date(1000),
        isUrgent: false
      }))
    } as unknown as BurstRepository;
    const handler: BurstReadyHandler = {
      handle: vi.fn(async () => ({
        outcome: "COMPLETED" as const,
        messageCount: 1,
        draftId: "draft-1",
        notificationId: "notif-draft-1"
      }))
    };
    const dispatcher = {
      dispatchNotification: vi.fn(async () => {
        throw new Error("Transient Telegram network error");
      })
    } as unknown as NotificationDispatcher;

    const coordinator = new ChatBurstCoordinator(
      sql,
      alarm,
      burstRepo,
      handler,
      () => 20_000,
      dispatcher
    );

    // Must not throw even if immediate notification dispatch fails
    await expect(coordinator.handleAlarm()).resolves.toBeUndefined();
    expect(dispatcher.dispatchNotification).toHaveBeenCalledWith("notif-draft-1");
    expect(state?.status).toBe("IDLE");
  });

  it("9. NotificationDispatcher skips already-SENT notifications on retry without duplicating Telegram messages", async () => {
    const notificationRepo = {
      claimNotificationForSend: vi.fn(async () => null)
    } as unknown as NotificationRepository;
    const gateway: TelegramGateway = {
      sendConfigMessage: vi.fn(),
      editConfigMessage: vi.fn(),
      answerCallbackQuery: vi.fn(),
      sendBusinessMessage: vi.fn()
    };

    const dispatcher = new NotificationDispatcher(notificationRepo, gateway);
    await dispatcher.dispatchNotification("notif-already-sent");

    expect(gateway.sendConfigMessage).not.toHaveBeenCalled();
  });

  it("10. wrangler.toml defines isolated staging environment, queues, and Durable Object binding", () => {
    const toml = readFileSync(resolve(process.cwd(), "wrangler.toml"), "utf8");
    expect(toml).toContain("[env.staging]");
    expect(toml).toContain('name = "qoqer-rizz-staging"');
    expect(toml).toContain('APP_ENV = "staging"');
    expect(toml).toContain('AI_PROVIDER = "gemini"');
    expect(toml).toContain('queue = "outbox-retry-staging"');
    expect(toml).toContain('queue = "outbox-dlq-staging"');
    expect(toml).toContain('dead_letter_queue = "outbox-dlq-staging"');
    expect(toml).toContain('[[env.staging.durable_objects.bindings]]');
    expect(toml).toContain('class_name = "ChatBurstDO"');
  });
});
