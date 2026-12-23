import { describe, expect, it, vi } from "vitest";
import {
  AiReplyBurstReadyHandler,
  InferenceBudgetExhaustedError
} from "../../src/application/burst-ready-handler.js";
import {
  ChatBurstCoordinator,
  type BurstAlarmAdapter,
  type BurstSqlAdapter,
  type BurstStateRow
} from "../../src/durable-objects/chat-burst-do.js";
import { AiProviderError, type AiProvider } from "../../src/ports/ai-provider.js";
import type {
  BurstRepository,
  DraftGenerationRepository,
  LearningSignalRepository,
  PersonalityRepository
} from "../../src/ports/repositories.js";

function createInMemoryBurstDoEnv() {
  let state: BurstStateRow | null = null;
  const seenEvents = new Set<string>();
  let alarmMs: number | null = null;
  const currentNowMs = 1_700_000_000_000;

  const sql: BurstSqlAdapter = {
    transaction<T>(fn: () => T): T {
      return fn();
    },
    exec<T extends Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const q = query.trim().replace(/\s+/g, " ");
      if (q.startsWith("CREATE TABLE")) {
        return { toArray: () => [] as T[], rowsWritten: 0 };
      }
      if (q.startsWith("SELECT * FROM burst_state")) {
        return { toArray: () => (state ? [state as unknown as T] : []), rowsWritten: 0 };
      }
      if (q.startsWith("SELECT outbox_event_id FROM seen_events")) {
        const id = String(bindings[0]);
        return {
          toArray: () => (seenEvents.has(id) ? ([{ outbox_event_id: id }] as unknown as T[]) : []),
          rowsWritten: 0
        };
      }
      if (q.startsWith("INSERT OR IGNORE INTO seen_events")) {
        seenEvents.add(String(bindings[0]));
        return { toArray: () => [] as T[], rowsWritten: 1 };
      }
      if (q.startsWith("INSERT INTO burst_state")) {
        state = {
          id: 1,
          status: "PENDING_BURST",
          terminal_reason: null,
          generation: Number(bindings[0]),
          burst_started_at_ms: Number(bindings[1]),
          scheduled_reply_at_ms: Number(bindings[2]),
          max_wait_at_ms: Number(bindings[3]),
          is_urgent: Number(bindings[4]),
          owner_id: String(bindings[5]),
          business_connection_id: String(bindings[6]),
          contact_id: String(bindings[7]),
          updated_at_ms: Number(bindings[8])
        };
        return { toArray: () => [] as T[], rowsWritten: 1 };
      }
      if (q.startsWith("UPDATE burst_state SET status = 'PROCESSING'")) {
        if (state && state.status === "PENDING_BURST" && state.generation === Number(bindings[1])) {
          state = { ...state, status: "PROCESSING", updated_at_ms: Number(bindings[0]) };
          return { toArray: () => [] as T[], rowsWritten: 1 };
        }
        return { toArray: () => [] as T[], rowsWritten: 0 };
      }
      if (q.startsWith("UPDATE burst_state SET status = 'PENDING_BURST'")) {
        if (state && state.status === "PROCESSING" && state.generation === Number(bindings[1])) {
          state = { ...state, status: "PENDING_BURST", updated_at_ms: Number(bindings[0]) };
          return { toArray: () => [] as T[], rowsWritten: 1 };
        }
        return { toArray: () => [] as T[], rowsWritten: 0 };
      }
      if (q.startsWith("UPDATE burst_state SET status = 'IDLE'")) {
        if (state && state.generation === Number(bindings[1])) {
          state = { ...state, status: "IDLE", updated_at_ms: Number(bindings[0]) };
          return { toArray: () => [] as T[], rowsWritten: 1 };
        }
        return { toArray: () => [] as T[], rowsWritten: 0 };
      }
      return { toArray: () => [] as T[], rowsWritten: 0 };
    }
  };

  const alarm: BurstAlarmAdapter = {
    getAlarm: async () => alarmMs,
    setAlarm: async (ms) => {
      alarmMs = ms;
    },
    deleteAlarm: async () => {
      alarmMs = null;
    }
  };

  return {
    sql,
    alarm,
    nowMs: () => currentNowMs,
    getState: () => state
  };
}

function makeCoordinatorWithAiHandler(overrides?: {
  remainingLeaseMs?: number;
  aiError?: Error;
  commitError?: Error;
}) {
  const env = createInMemoryBurstDoEnv();
  let committedCount = 0;
  let burstActive = true;

  const burstRepo: BurstRepository = {
    claimForProcessing: vi.fn(async (input) => {
      if (!burstActive) {
        return { outcome: "NOT_PENDING" as const, status: "IDLE" as const };
      }
      return {
        outcome: "CLAIMED" as const,
        burstId: "burst-1",
        generation: input.expectedGeneration,
        leaseToken: input.leaseToken,
        leaseUntil: new Date(1_700_000_060_000),
        burstStartedAt: new Date(1_700_000_000_000),
        isUrgent: false
      };
    }),
    getAuthoritativeBurstState: vi.fn(async () => ({
      outcome: "ACTIVE_PROCESSING_LEASE" as const,
      generation: 1
    })),
    validateProcessingLease: vi.fn(async () => ({
      valid: true as const,
      remainingLeaseMs: overrides?.remainingLeaseMs ?? 50_000
    })),
    completeBurstProcessingAtomically: vi.fn(),
    releaseProcessingOnFailure: vi.fn(async () => ({ released: true })),
    listNonDeletedBurstMessages: vi.fn(async () => [
      {
        id: "msg-1",
        telegramMessageId: 101,
        text: "hey what are you up to?",
        sentAt: new Date(1_700_000_000_000)
      }
    ]),
    listRecentConversationMessages: vi.fn(async () => []),
    findOverdueBursts: vi.fn(async () => []),
    recoverExpiredProcessingBursts: vi.fn(async () => [])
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

  const draftGenerationRepo: DraftGenerationRepository = {
    commitBurstDraftAtomically: vi.fn(async () => {
      if (overrides?.commitError) {
        throw overrides.commitError;
      }
      if (!burstActive) {
        return { outcome: "SUPERSEDED" as const };
      }
      burstActive = false;
      committedCount += 1;
      return {
        outcome: "DRAFT_CREATED" as const,
        draftId: `draft-${committedCount}`,
        notificationId: `notif-${committedCount}`
      };
    }),
    approveDraftAtomically: vi.fn(),
    editAndApproveDraftAtomically: vi.fn(),
    rejectDraftAtomically: vi.fn()
  };

  const generateStructured = vi.fn(async () => {
    if (overrides?.aiError) {
      throw overrides.aiError;
    }
    return {
      shouldReply: true,
      intent: "casual",
      contactMood: "friendly",
      humourOrSarcasmDetected: false,
      uncertaintyScore: 0.1,
      replyText: "just wrapping up some work, you?"
    };
  });

  const aiProvider: AiProvider = {
    providerName: "gemini",
    generateText: vi.fn(),
    generateStructured:
      generateStructured as unknown as AiProvider["generateStructured"]
  };

  const handler = new AiReplyBurstReadyHandler(
    burstRepo,
    personalityRepo,
    learningSignalRepo,
    draftGenerationRepo,
    aiProvider
  );

  const coordinator = new ChatBurstCoordinator(
    env.sql,
    env.alarm,
    burstRepo,
    handler,
    env.nowMs
  );

  return {
    env,
    burstRepo,
    draftGenerationRepo,
    coordinator,
    getCommittedCount: () => committedCount
  };
}

const enqueueEvent = {
  outboxEventId: "evt-1",
  ownerId: "owner-1",
  businessConnectionId: "conn-1",
  contactId: "contact-1",
  messageId: "msg-1",
  generation: 1,
  receivedAtMs: 1_700_000_000_000,
  burstStartedAtMs: 1_700_000_000_000,
  scheduledReplyAtMs: 1_700_000_012_000,
  maxWaitAtMs: 1_700_000_045_000,
  isUrgent: false
};

describe("ChatBurstCoordinator + AiReplyBurstReadyHandler failure-path integration (Milestone 3A)", () => {
  const failureCases: Array<{
    name: string;
    setup: Parameters<typeof makeCoordinatorWithAiHandler>[0];
    expectedError: new (...args: never[]) => Error;
  }> = [
    {
      name: "AI timeout",
      setup: { aiError: new AiProviderError("TIMEOUT", true, "Gemini request timed out") },
      expectedError: AiProviderError
    },
    {
      name: "AI rate limit (429)",
      setup: { aiError: new AiProviderError("RATE_LIMIT", true, "Rate limited", 429) },
      expectedError: AiProviderError
    },
    {
      name: "invalid model output",
      setup: { aiError: new AiProviderError("INVALID_OUTPUT", false, "Malformed JSON") },
      expectedError: AiProviderError
    },
    {
      name: "insufficient inference budget",
      setup: { remainingLeaseMs: 12_000 },
      expectedError: InferenceBudgetExhaustedError
    },
    {
      name: "database commit failure",
      setup: { commitError: new Error("PG connection reset during commit") },
      expectedError: Error
    }
  ];

  it.each(failureCases)(
    "releases PG processing lease, resets local DO state to PENDING_BURST, and creates 0 drafts on $name",
    async ({ setup, expectedError }) => {
      const ctx = makeCoordinatorWithAiHandler(setup);
      await ctx.coordinator.handleEnqueueContactMessage(enqueueEvent);

      await expect(ctx.coordinator.handleAlarm()).rejects.toThrow(expectedError);

      expect(ctx.burstRepo.releaseProcessingOnFailure).toHaveBeenCalledTimes(1);
      expect(ctx.burstRepo.releaseProcessingOnFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          burstId: "burst-1",
          expectedGeneration: 1
        })
      );
      expect(ctx.env.getState()?.status).toBe("PENDING_BURST");
      expect(ctx.getCommittedCount()).toBe(0);
    }
  );

  it("recovers and commits exactly one draft on retry without producing duplicates", async () => {
    const ctx = makeCoordinatorWithAiHandler();
    await ctx.coordinator.handleEnqueueContactMessage(enqueueEvent);

    // First alarm succeeds -> IDLE, 1 draft
    await ctx.coordinator.handleAlarm();
    expect(ctx.env.getState()?.status).toBe("IDLE");
    expect(ctx.getCommittedCount()).toBe(1);

    // Second alarm invocation is a no-op -> still 1 draft
    await ctx.coordinator.handleAlarm();
    expect(ctx.getCommittedCount()).toBe(1);
  });
});
