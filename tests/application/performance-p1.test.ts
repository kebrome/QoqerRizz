import { describe, expect, it, vi } from "vitest";
import { AiReplyBurstReadyHandler } from "../../src/application/burst-ready-handler.js";
import { ConfigBotService } from "../../src/application/config-bot-service.js";
import { DraftSendService } from "../../src/application/draft-send-service.js";
import { OutboxDispatcher } from "../../src/application/outbox-dispatcher.js";
import type { AiProvider } from "../../src/ports/ai-provider.js";
import type { BurstScheduler } from "../../src/ports/burst-scheduler.js";
import type {
  BurstRepository,
  DraftGenerationRepository,
  DraftSendRepository,
  LearningSignalRepository,
  OutboxRepository,
  PersonalityRepository
} from "../../src/ports/repositories.js";
import type { TelegramGateway } from "../../src/ports/telegram-gateway.js";

describe("Performance Phase P1-A, P1-B, and P1-C", () => {
  it("1. ConfigBotService approval & edit-approve dispatch immediately via outboxDispatcher without queue hop", async () => {
    const waitUntilPromises: Promise<unknown>[] = [];
    const outboxQueue = { send: vi.fn(async () => {}) };
    const outboxDispatcher = {
      dispatchWithQueueFallback: vi.fn(async () => "DELIVERED")
    };

    const draftGenerationRepo = {
      approveDraftAtomically: vi.fn(async () => ({
        outcome: "APPROVED" as const,
        outboxEventId: "outbox-approve-1",
        notificationId: "notif-1"
      })),
      editAndApproveDraftAtomically: vi.fn(async () => ({
        outcome: "APPROVED" as const,
        outboxEventId: "outbox-edit-1",
        notificationId: "notif-2"
      }))
    } as unknown as DraftGenerationRepository;

    const ownerRepo = {
      findByTelegramUserId: vi.fn(async () => ({
        id: "owner-1",
        configTelegramUserId: 1001,
        configChatId: 1001,
        status: "ACTIVE",
        consentedAt: new Date(),
        replyMode: "APPROVAL",
        defaultNewContactTone: "casual and warm",
        burstWindowSec: 6,
        maxWaitSec: 45,
        autoPauseOnOwnerReplyMin: 30,
        uncertaintyThreshold: 0.65,
        onboardingStateJson: {}
      })),
      recordConfigUpdate: vi.fn(),
      getOrCreateOwner: vi.fn(),
      updateInteractionState: vi.fn()
    };

    const svc = new ConfigBotService({
      env: {
        APP_ENV: "staging",
        SYNTHETIC_DATA_ONLY: true,
        AI_PROVIDER: "gemini",
        GEMINI_MODEL: "gemini-3.5-flash-lite",
        GEMINI_TEMPERATURE: 0.7,
        AI_RATE_LIMIT_OWNER_24H: 100,
        AI_RATE_LIMIT_CONTACT_24H: 30,
        DATABASE_URL: "postgres://fake",
        CONFIG_BOT_TOKEN: "secret-config-token",
        CONFIG_BOT_WEBHOOK_SECRET: "secret-hook",
        BUSINESS_BOT_TOKEN: "secret-biz-token",
        BUSINESS_BOT_WEBHOOK_SECRET: "secret-biz-hook",
        BUSINESS_BOT_ID: 999
      },
      ownerRepo: ownerRepo as never,
      connectionRepo: {
        listByOwnerId: vi.fn(async () => [
          {
            id: "conn-1",
            ownerId: "owner-1",
            telegramConnectionId: "tg-conn-1",
            status: "ACTIVE",
            isEnabled: true,
            assistantEnabled: true,
            rightsJson: { canReply: true }
          }
        ])
      } as never,
      notificationRepo: {} as never,
      notificationDispatcher: {
        dispatchNotification: vi.fn(async () => "SENT")
      } as never,
      pendingReplayService: {} as never,
      telegramGateway: {
        answerCallbackQuery: vi.fn(async () => ({ ok: true })),
        sendConfigMessage: vi.fn(async () => ({ ok: true, telegramMessageId: 1 }))
      } as never,
      draftGenerationRepo,
      outboxQueue,
      outboxDispatcher,
      waitUntil: (p) => waitUntilPromises.push(p)
    });

    await svc.handleUpdate({
      update_id: 5001,
      callback_query: {
        id: "cb-1",
        from: { id: 1001, first_name: "Owner" },
        data: "draft:approve:draft-1",
        message: { message_id: 10, chat: { id: 1001, type: "private" } }
      }
    } as never);

    await Promise.all(waitUntilPromises);
    expect(outboxDispatcher.dispatchWithQueueFallback).toHaveBeenCalledWith(
      "outbox-approve-1"
    );
    expect(outboxQueue.send).not.toHaveBeenCalled();
  });

  it("1b & 4. AiReplyBurstReadyHandler AUTO-send dispatches via outboxDispatcher in waitUntil without queue hop", async () => {
    const waitUntilPromises: Promise<unknown>[] = [];
    const outboxQueue = { send: vi.fn(async () => {}) };
    const outboxDispatcher = {
      dispatchWithQueueFallback: vi.fn(async () => "DELIVERED")
    };

    const handler = new AiReplyBurstReadyHandler(
      {
        validateProcessingLease: vi.fn(async () => ({
          valid: true,
          remainingLeaseMs: 25_000
        })),
        listNonDeletedBurstMessages: vi.fn(async () => [
          {
            id: "m1",
            telegramMessageId: 101,
            senderRole: "CONTACT" as const,
            text: "Secret private user message",
            sentAt: new Date(1000)
          }
        ]),
        listRecentConversationMessages: vi.fn(async () => []),
        getConversationParticipantContext: vi.fn(async () => null)
      } as unknown as BurstRepository,
      { getActiveProfile: vi.fn(async () => null) } as unknown as PersonalityRepository,
      { listRecentPartnerFeedback: vi.fn(async () => []) } as unknown as LearningSignalRepository,
      {
        commitBurstDraftAtomically: vi.fn(async () => ({
          outcome: "AUTO_SEND_QUEUED" as const,
          draftId: "draft-auto-1",
          outboxEventId: "outbox-auto-1"
        }))
      } as unknown as DraftGenerationRepository,
      {
        providerName: "mock",
        generateStructured: vi.fn(async (req) =>
          req.schema.parse({
            shouldReply: true,
            intent: "banter",
            contactMood: "playful",
            humourOrSarcasmDetected: false,
            uncertaintyScore: 0.1,
            boundaryAssessment: "NONE",
            selectedStyles: ["PLAYFUL"],
            conversationalMove: "RETURN_TEASE",
            replyText: "Private generated reply text"
          })
        ),
        generateText: vi.fn(async () => "")
      } as unknown as AiProvider,
      outboxQueue,
      undefined,
      undefined,
      0.7,
      outboxDispatcher,
      (p) => waitUntilPromises.push(p)
    );

    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      const res = await handler.handle({
        burstId: "burst-1",
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        expectedGeneration: 1,
        leaseToken: "lease-1",
        isUrgent: false
      });

      await Promise.all(waitUntilPromises);
      expect(res.outcome).toBe("COMPLETED");
      expect(outboxDispatcher.dispatchWithQueueFallback).toHaveBeenCalledWith(
        "outbox-auto-1"
      );
      expect(outboxQueue.send).not.toHaveBeenCalled();

      const logged = infoSpy.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logged).toContain("ai_burst_handler_timing");
      expect(logged).toContain("geminiPrimaryMs");
      expect(logged).not.toContain("Secret private user message");
      expect(logged).not.toContain("Private generated reply text");
    } finally {
      infoSpy.mockRestore();
    }
  });

  it("2 & 3. OutboxDispatcher falls back to retryQueue on failure and prevents duplicate Telegram sends", async () => {
    const retryQueue = { send: vi.fn(async () => {}) };
    let leased = false;

    const outboxRepo = {
      findById: vi.fn(async () => ({
        id: "outbox-1",
        ownerId: "owner-1",
        contactId: "contact-1",
        businessConnectionId: "conn-1",
        replyDraftId: "draft-1",
        eventType: "SEND_DRAFT" as const,
        payloadJson: {},
        status: "PENDING" as const,
        attempts: 0,
        leaseToken: null,
        leaseUntil: null
      })),
      claimWithLease: vi.fn(async () => {
        if (leased) return null;
        leased = true;
        return {
          id: "outbox-1",
          ownerId: "owner-1",
          contactId: "contact-1",
          businessConnectionId: "conn-1",
          replyDraftId: "draft-1",
          eventType: "SEND_DRAFT" as const,
          payloadJson: {},
          status: "PENDING" as const,
          attempts: 0,
          leaseToken: "lease-1",
          leaseUntil: new Date(Date.now() + 30_000)
        };
      })
    } as unknown as OutboxRepository;

    const tgGateway = {
      sendBusinessMessage: vi.fn(async () => ({
        ok: true as const,
        telegramMessageId: 777,
        sentAtUnix: 1700000000
      }))
    } as unknown as TelegramGateway;

    const draftSendService = new DraftSendService(
      {
        authorizeDraftSendAtomically: vi.fn(async () => ({
          outcome: "AUTHORIZED" as const,
          draft: {
            id: "draft-1",
            ownerId: "owner-1",
            contactId: "contact-1",
            businessConnectionId: "conn-1",
            telegramConnectionId: "tg-conn-1",
            contactTelegramChatId: 555,
            draftText: "Confidential draft text",
            replyToTelegramMsgId: 10
          }
        })),
        markDraftSentAtomically: vi.fn(async () => {})
      } as unknown as DraftSendRepository,
      tgGateway
    );

    const dispatcher = new OutboxDispatcher(
      outboxRepo,
      {} as BurstScheduler,
      retryQueue,
      undefined,
      undefined,
      undefined,
      draftSendService
    );

    const [r1, r2] = await Promise.all([
      dispatcher.dispatchWithQueueFallback("outbox-1"),
      dispatcher.dispatchWithQueueFallback("outbox-1")
    ]);
    expect([r1, r2].sort()).toEqual(["DELIVERED", "SKIPPED"]);
    expect(tgGateway.sendBusinessMessage).toHaveBeenCalledTimes(1);
    expect(retryQueue.send).not.toHaveBeenCalled();

    // Failure in immediate dispatch falls back to retryQueue
    const failingDispatcher = new OutboxDispatcher(
      {
        findById: vi.fn(async () => {
          throw new Error("Transient DB failure");
        })
      } as unknown as OutboxRepository,
      {} as BurstScheduler,
      retryQueue
    );

    await expect(
      failingDispatcher.dispatchWithQueueFallback("outbox-err")
    ).rejects.toThrow("Transient DB failure");
    expect(retryQueue.send).toHaveBeenCalledWith({ outboxEventId: "outbox-err" });
  });

  it("5. Parallel context loading propagates loader errors cleanly", async () => {
    const handler = new AiReplyBurstReadyHandler(
      {
        validateProcessingLease: vi.fn(async () => ({
          valid: true,
          remainingLeaseMs: 25_000
        })),
        listNonDeletedBurstMessages: vi.fn(async () => [
          {
            id: "m1",
            telegramMessageId: 1,
            senderRole: "CONTACT" as const,
            text: "Hello",
            sentAt: new Date(1000)
          }
        ]),
        listRecentConversationMessages: vi.fn(async () => {
          throw new Error("Context query failed");
        })
      } as unknown as BurstRepository,
      { getActiveProfile: vi.fn(async () => null) } as unknown as PersonalityRepository,
      { listRecentPartnerFeedback: vi.fn(async () => []) } as unknown as LearningSignalRepository,
      {} as DraftGenerationRepository,
      {} as AiProvider
    );

    await expect(
      handler.handle({
        burstId: "b1",
        ownerId: "o1",
        businessConnectionId: "c1",
        contactId: "ct1",
        expectedGeneration: 1,
        leaseToken: "l1",
        isUrgent: false
      })
    ).rejects.toThrow("Context query failed");
  });
});
