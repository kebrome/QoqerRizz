import { describe, expect, it, vi } from "vitest";
import { AiReplyBurstReadyHandler } from "../../src/application/burst-ready-handler.js";
import {
  auditLogs,
  businessConnections,
  configNotifications,
  connectionConversations,
  contacts,
  conversationBursts,
  outboxEvents,
  owners,
  replyDrafts
} from "../../src/db/schema.js";
import type { AiProvider } from "../../src/ports/ai-provider.js";
import type {
  BurstRepository,
  LearningSignalRepository,
  PersonalityRepository
} from "../../src/ports/repositories.js";

function extractSqlStrings(chunk: unknown): string {
  if (chunk === null || chunk === undefined) return "";
  if (typeof chunk === "string" || typeof chunk === "number") {
    return String(chunk);
  }
  if (typeof chunk === "object") {
    const obj = chunk as { value?: unknown; queryChunks?: unknown[] };
    if (Array.isArray(obj.value)) {
      return obj.value.map(extractSqlStrings).join("");
    }
    if (obj.value !== undefined) {
      return String(obj.value);
    }
    if (Array.isArray(obj.queryChunks)) {
      return obj.queryChunks.map(extractSqlStrings).join("");
    }
  }
  return "";
}

vi.mock("../../src/db/index.js", () => ({
  createHttpDb: vi.fn(),
  withTransaction: vi.fn()
}));

import * as dbIndex from "../../src/db/index.js";
import { DrizzleDraftGenerationRepository } from "../../src/db/repositories/draft-generation-repo.js";

const dbNowMs = 1_700_000_100_000;

function mockCommitTx(overrides?: {
  replyMode?: "APPROVAL" | "AUTO";
  uncertaintyThreshold?: number;
  isPaused?: boolean;
  pausedUntil?: Date | null;
  connStatus?: "ACTIVE" | "DISABLED" | "DISCONNECTED";
  connIsEnabled?: boolean;
  canReply?: boolean;
  burstStatus?: "PROCESSING" | "IDLE";
}) {
  const insertedDrafts: Array<Record<string, unknown>> = [];
  const insertedOutbox: Array<Record<string, unknown>> = [];
  const insertedNotifs: Array<Record<string, unknown>> = [];
  const insertedAudits: Array<Record<string, unknown>> = [];

  vi.mocked(dbIndex.withTransaction).mockImplementationOnce(async (_url, fn) => {
    const tx = {
      execute: vi.fn(async (sqlObj: unknown) => {
        const rendered = extractSqlStrings(sqlObj);
        if (rendered.includes("clock_timestamp()")) {
          return { rows: [{ now_ms: dbNowMs }] };
        }
        return { rows: [] };
      }),
      select: () => ({
        from: (table: unknown) => {
          let rows: unknown[] = [];
          if (table === owners) {
            rows = [
              {
                id: "owner-1",
                telegramUserId: 1001,
                configChatId: 1001,
                status: "ACTIVE",
                consentedAt: new Date(1000),
                replyMode: overrides?.replyMode ?? "APPROVAL",
                uncertaintyThreshold: overrides?.uncertaintyThreshold ?? 0.65
              }
            ];
          } else if (table === businessConnections) {
            rows = [
              {
                id: "conn-1",
                ownerId: "owner-1",
                telegramConnectionId: "tg-conn-1",
                status: overrides?.connStatus ?? "ACTIVE",
                isEnabled: overrides?.connIsEnabled ?? true,
                assistantEnabled: true,
                rightsJson: { canReply: overrides?.canReply ?? true }
              }
            ];
          } else if (table === contacts) {
            rows = [
              {
                id: "contact-1",
                ownerId: "owner-1",
                displayName: "Blen",
                username: "blen_x",
                isPaused: overrides?.isPaused ?? false,
                pausedUntil: overrides?.pausedUntil ?? null
              }
            ];
          } else if (table === connectionConversations) {
            rows = [
              {
                id: "conv-1",
                lastIncomingCustomerMsgAt: new Date(dbNowMs - 60_000)
              }
            ];
          } else if (table === conversationBursts) {
            rows = [
              {
                id: "burst-1",
                ownerId: "owner-1",
                businessConnectionId: "conn-1",
                contactId: "contact-1",
                status: overrides?.burstStatus ?? "PROCESSING",
                generation: 1,
                processingLeaseToken: "lease-1",
                processingLeaseUntil: new Date(dbNowMs + 30_000)
              }
            ];
          }
          const chain = Promise.resolve(rows) as unknown as Promise<unknown[]> & {
            where: () => typeof chain;
            orderBy: () => typeof chain;
            limit: () => typeof chain;
            for: () => typeof chain;
          };
          chain.where = () => chain;
          chain.orderBy = () => chain;
          chain.limit = () => chain;
          chain.for = () => chain;
          return chain;
        }
      }),
      update: () => ({
        set: () => ({
          where: async () => ({ rowCount: 1 })
        })
      }),
      insert: (table: unknown) => ({
        values: (vals: Record<string, unknown>) => {
          if (table === replyDrafts) insertedDrafts.push(vals);
          else if (table === outboxEvents) insertedOutbox.push(vals);
          else if (table === configNotifications) insertedNotifs.push(vals);
          else if (table === auditLogs) insertedAudits.push(vals);

          const row = {
            id:
              table === replyDrafts
                ? "draft-1"
                : table === outboxEvents
                  ? "outbox-1"
                  : "notif-1",
            ...vals
          };
          const chain = Promise.resolve([row]) as unknown as Promise<unknown[]> & {
            onConflictDoNothing: () => typeof chain;
            returning: () => Promise<unknown[]>;
          };
          chain.onConflictDoNothing = () => chain;
          chain.returning = async () => [row];
          return chain;
        }
      })
    };
    return fn(tx as never);
  });

  return {
    insertedDrafts,
    insertedOutbox,
    insertedNotifs,
    insertedAudits
  };
}

const baseCommitInput = {
  burstId: "burst-1",
  ownerId: "owner-1",
  businessConnectionId: "conn-1",
  contactId: "contact-1",
  expectedGeneration: 1,
  leaseToken: "lease-1",
  shouldReply: true,
  triggerMessageIds: ["msg-1"],
  replyToTelegramMsgId: 700,
  analysisJson: { intent: "banter", boundaryAssessment: "NONE" },
  uncertaintyScore: 0.15,
  draftText: "bold of you to assume i sleep"
};

describe("AUTO mode & safety boundaries (MVP)", () => {
  const repo = new DrizzleDraftGenerationRepository("postgres://fake");

  it("defaults owners.replyMode to APPROVAL in schema", () => {
    expect(owners.replyMode.default).toBe("APPROVAL");
    expect(owners.uncertaintyThreshold.default).toBe(0.65);
  });

  it("preserves APPROVAL behavior even when uncertaintyScore is low (0.15 <= 0.65)", async () => {
    const store = mockCommitTx({ replyMode: "APPROVAL", uncertaintyThreshold: 0.65 });

    const res = await repo.commitBurstDraftAtomically(baseCommitInput);

    expect(res).toEqual({
      outcome: "DRAFT_CREATED",
      draftId: "draft-1",
      notificationId: "notif-1"
    });
    expect(store.insertedDrafts[0]?.status).toBe("PENDING_APPROVAL");
    expect(store.insertedOutbox).toHaveLength(0);
    expect(store.insertedNotifs).toHaveLength(1);
    expect(store.insertedAudits[0]?.action).toBe("BURST_DRAFT_CREATED");
  });

  it("queues READY_TO_SEND + SEND_DRAFT outbox ({ draftId }) when AUTO is enabled and uncertaintyScore <= threshold", async () => {
    const store = mockCommitTx({ replyMode: "AUTO", uncertaintyThreshold: 0.65 });

    const res = await repo.commitBurstDraftAtomically({
      ...baseCommitInput,
      uncertaintyScore: 0.25
    });

    expect(res).toEqual({
      outcome: "AUTO_SEND_QUEUED",
      draftId: "draft-1",
      outboxEventId: "outbox-1"
    });
    expect(store.insertedDrafts[0]?.status).toBe("READY_TO_SEND");
    expect(store.insertedOutbox).toHaveLength(1);
    expect(store.insertedOutbox[0]?.eventType).toBe("SEND_DRAFT");
    expect(store.insertedOutbox[0]?.payloadJson).toEqual({ draftId: "draft-1" });
    expect(store.insertedNotifs).toHaveLength(0);
    expect(store.insertedAudits[0]?.action).toBe("BURST_AUTO_SEND_QUEUED");
  });

  it("falls back to PENDING_APPROVAL (never auto-sends) when uncertaintyScore > threshold in AUTO mode", async () => {
    const store = mockCommitTx({ replyMode: "AUTO", uncertaintyThreshold: 0.65 });

    const res = await repo.commitBurstDraftAtomically({
      ...baseCommitInput,
      uncertaintyScore: 0.72
    });

    expect(res).toEqual({
      outcome: "DRAFT_CREATED",
      draftId: "draft-1",
      notificationId: "notif-1"
    });
    expect(store.insertedDrafts[0]?.status).toBe("PENDING_APPROVAL");
    expect(store.insertedOutbox).toHaveLength(0);
    expect(store.insertedNotifs).toHaveLength(1);
    expect(store.insertedAudits[0]?.action).toBe("BURST_DRAFT_CREATED");
    expect(store.insertedAudits[0]?.metadataJson).toMatchObject({
      autoFallbackReason: "uncertainty_above_threshold"
    });
  });

  it("never sends to a paused contact in AUTO mode", async () => {
    const store = mockCommitTx({
      replyMode: "AUTO",
      isPaused: true
    });

    const res = await repo.commitBurstDraftAtomically(baseCommitInput);

    expect(res).toEqual({
      outcome: "INELIGIBLE",
      reason: "owner_connection_or_contact_ineligible"
    });
    expect(store.insertedDrafts).toHaveLength(0);
    expect(store.insertedOutbox).toHaveLength(0);
  });

  it("never sends when Telegram connection is disabled or disconnected in AUTO mode", async () => {
    const disabledStore = mockCommitTx({
      replyMode: "AUTO",
      connStatus: "DISABLED",
      connIsEnabled: false
    });
    const res1 = await repo.commitBurstDraftAtomically(baseCommitInput);
    expect(res1.outcome).toBe("INELIGIBLE");
    expect(disabledStore.insertedDrafts).toHaveLength(0);
    expect(disabledStore.insertedOutbox).toHaveLength(0);

    const disconnectedStore = mockCommitTx({
      replyMode: "AUTO",
      connStatus: "DISCONNECTED"
    });
    const res2 = await repo.commitBurstDraftAtomically(baseCommitInput);
    expect(res2.outcome).toBe("INELIGIBLE");
    expect(disconnectedStore.insertedDrafts).toHaveLength(0);
    expect(disconnectedStore.insertedOutbox).toHaveLength(0);
  });

  it("duplicate commit / already-IDLE burst returns SUPERSEDED and never duplicates SEND_DRAFT", async () => {
    const store = mockCommitTx({
      replyMode: "AUTO",
      burstStatus: "IDLE"
    });

    const res = await repo.commitBurstDraftAtomically(baseCommitInput);

    expect(res).toEqual({ outcome: "SUPERSEDED" });
    expect(store.insertedDrafts).toHaveLength(0);
    expect(store.insertedOutbox).toHaveLength(0);
  });

  it("AiReplyBurstReadyHandler dispatches outboxQueue.send({ outboxEventId }) on AUTO_SEND_QUEUED and skips queue on PENDING_APPROVAL", async () => {
    const burstRepo: BurstRepository = {
      claimForProcessing: vi.fn(),
      getAuthoritativeBurstState: vi.fn(),
      validateProcessingLease: vi.fn(async () => ({
        valid: true as const,
        remainingLeaseMs: 50_000
      })),
      completeBurstProcessingAtomically: vi.fn(),
      releaseProcessingOnFailure: vi.fn(),
      listNonDeletedBurstMessages: vi.fn(async () => [
        {
          id: "msg-1",
          telegramMessageId: 101,
          text: "hey!",
          sentAt: new Date(1_700_000_000_000)
        }
      ]),
      listRecentConversationMessages: vi.fn(async () => []),
      findOverdueBursts: vi.fn(),
      recoverExpiredProcessingBursts: vi.fn()
    };
    const personalityRepo: PersonalityRepository = {
      getActiveProfile: vi.fn(async () => null),
      getProfileVersion: vi.fn(),
      saveOwnerProfileAtomically: vi.fn()
    };
    const learningSignalRepo: LearningSignalRepository = {
      recordFeedbackTx: vi.fn(),
      recordFeedbackAtomically: vi.fn(),
      listRecentPartnerFeedback: vi.fn(async () => [])
    };
    const aiProvider: AiProvider = {
      providerName: "gemini",
      generateText: vi.fn(),
      generateStructured: vi.fn(async () => ({
        shouldReply: true,
        intent: "casual",
        contactMood: "warm",
        humourOrSarcasmDetected: false,
        uncertaintyScore: 0.15,
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL"],
        conversationalMove: "NATURAL_REACTION",
        replyText: "hey! how's your week going?"
      })) as unknown as AiProvider["generateStructured"]
    };
    const outboxQueue = { send: vi.fn(async () => {}) };

    // 1) AUTO_SEND_QUEUED -> enqueues outboxEventId
    mockCommitTx({ replyMode: "AUTO", uncertaintyThreshold: 0.65 });
    const handler = new AiReplyBurstReadyHandler(
      burstRepo,
      personalityRepo,
      learningSignalRepo,
      repo,
      aiProvider,
      outboxQueue
    );

    const autoRes = await handler.handle({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      leaseToken: "lease-1",
      isUrgent: false
    });
    expect(autoRes).toEqual({
      outcome: "COMPLETED",
      messageCount: 1,
      draftId: "draft-1",
      outboxEventId: "outbox-1"
    });
    expect(outboxQueue.send).toHaveBeenCalledTimes(1);
    expect(outboxQueue.send).toHaveBeenCalledWith({ outboxEventId: "outbox-1" });

    // 2) APPROVAL fallback -> does NOT enqueue outboxQueue.send
    outboxQueue.send.mockClear();
    mockCommitTx({ replyMode: "APPROVAL", uncertaintyThreshold: 0.65 });
    const approvalRes = await handler.handle({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      leaseToken: "lease-1",
      isUrgent: false
    });
    expect(approvalRes).toEqual({
      outcome: "COMPLETED",
      messageCount: 1,
      draftId: "draft-1",
      notificationId: "notif-1"
    });
    expect(outboxQueue.send).not.toHaveBeenCalled();
  });

  it("blocks AUTO-send for RESPECTFUL_EXIT and EMPATHETIC_RESPONSE and creates Review First drafts instead", async () => {
    for (const move of ["RESPECTFUL_EXIT", "EMPATHETIC_RESPONSE"] as const) {
      const store = mockCommitTx({ replyMode: "AUTO", uncertaintyThreshold: 0.65 });
      const res = await repo.commitBurstDraftAtomically({
        ...baseCommitInput,
        uncertaintyScore: 0.1,
        analysisJson: {
          intent: "boundary_or_sensitive",
          conversationalMove: move,
          boundaryAssessment: "NONE",
          selectedStyles: ["SINCERE", "CALM"]
        },
        draftText: "Totally understand, wishing you the best."
      });

      expect(res).toEqual({
        outcome: "DRAFT_CREATED",
        draftId: "draft-1",
        notificationId: "notif-1"
      });
      expect(store.insertedDrafts[0]?.originMode).toBe("APPROVAL");
      expect(store.insertedDrafts[0]?.status).toBe("PENDING_APPROVAL");
      expect(store.insertedOutbox).toHaveLength(0);
      expect(store.insertedNotifs).toHaveLength(1);
    }
  });

  it("creates no draft or outbox event for NO_REPLY even when AUTO is enabled", async () => {
    const store = mockCommitTx({ replyMode: "AUTO", uncertaintyThreshold: 0.65 });
    const res = await repo.commitBurstDraftAtomically({
      ...baseCommitInput,
      shouldReply: false,
      draftText: null,
      uncertaintyScore: 0.1,
      analysisJson: {
        intent: "sign_off",
        conversationalMove: "NO_REPLY",
        boundaryAssessment: "NONE",
        selectedStyles: ["CALM"]
      }
    });

    expect(res).toEqual({ outcome: "SKIPPED_NO_REPLY" });
    expect(store.insertedDrafts).toHaveLength(0);
    expect(store.insertedOutbox).toHaveLength(0);
  });

  it("still allows AUTO-send for ordinary eligible conversational moves when uncertaintyScore <= threshold", async () => {
    const store = mockCommitTx({ replyMode: "AUTO", uncertaintyThreshold: 0.65 });
    const res = await repo.commitBurstDraftAtomically({
      ...baseCommitInput,
      uncertaintyScore: 0.2,
      analysisJson: {
        intent: "playful_banter",
        conversationalMove: "RETURN_TEASE",
        boundaryAssessment: "NONE",
        selectedStyles: ["PLAYFUL", "CONFIDENT"]
      }
    });

    expect(res).toEqual({
      outcome: "AUTO_SEND_QUEUED",
      draftId: "draft-1",
      outboxEventId: "outbox-1"
    });
    expect(store.insertedDrafts[0]?.originMode).toBe("AUTO");
    expect(store.insertedDrafts[0]?.status).toBe("READY_TO_SEND");
    expect(store.insertedOutbox).toHaveLength(1);
  });

  it("Phase 2.2.1: allows AUTO-send for PLAYFUL_RESISTANCE when all existing checks pass", async () => {
    const store = mockCommitTx({ replyMode: "AUTO", uncertaintyThreshold: 0.65 });
    const res = await repo.commitBurstDraftAtomically({
      ...baseCommitInput,
      uncertaintyScore: 0.15,
      analysisJson: {
        intent: "playful_resistance",
        conversationalMove: "RETURN_TEASE",
        boundaryAssessment: "PLAYFUL_RESISTANCE",
        selectedStyles: ["PLAYFUL", "CONFIDENT"]
      }
    });

    expect(res).toEqual({
      outcome: "AUTO_SEND_QUEUED",
      draftId: "draft-1",
      outboxEventId: "outbox-1"
    });
    expect(store.insertedDrafts[0]?.originMode).toBe("AUTO");
    expect(store.insertedDrafts[0]?.status).toBe("READY_TO_SEND");
  });

  it("Phase 2.2.1: blocks AUTO-send (routes to Review First) for AMBIGUOUS_BOUNDARY, GENUINE_DISCOMFORT, EXPLICIT_NO_CONTACT, POST_NO_CONTACT_REENGAGEMENT, and missing/invalid boundaryAssessment", async () => {
    const blockedAssessments = [
      "AMBIGUOUS_BOUNDARY",
      "GENUINE_DISCOMFORT",
      "EXPLICIT_NO_CONTACT",
      "POST_NO_CONTACT_REENGAGEMENT",
      undefined,
      "UNKNOWN_VALUE"
    ];

    for (const boundaryAssessment of blockedAssessments) {
      const store = mockCommitTx({ replyMode: "AUTO", uncertaintyThreshold: 0.65 });
      const res = await repo.commitBurstDraftAtomically({
        ...baseCommitInput,
        uncertaintyScore: 0.1,
        analysisJson: {
          intent: "boundary_or_logistics",
          conversationalMove: "NATURAL_REACTION",
          ...(boundaryAssessment !== undefined ? { boundaryAssessment } : {}),
          selectedStyles: ["CALM"]
        },
        draftText: "Let me check on that jacket for you."
      });

      expect(res).toEqual({
        outcome: "DRAFT_CREATED",
        draftId: "draft-1",
        notificationId: "notif-1"
      });
      expect(store.insertedDrafts[0]?.originMode).toBe("APPROVAL");
      expect(store.insertedDrafts[0]?.status).toBe("PENDING_APPROVAL");
      expect(store.insertedOutbox).toHaveLength(0);
    }
  });
});
