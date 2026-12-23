import { describe, expect, it, vi } from "vitest";
import { AuditOnlyBurstReadyHandler } from "../../src/application/burst-ready-handler.js";
import {
  ChatBurstCoordinator,
  type BurstAlarmAdapter,
  type BurstSqlAdapter,
  type BurstStateRow
} from "../../src/durable-objects/chat-burst-do.js";
import type { BurstClaimResult, BurstRepository } from "../../src/ports/repositories.js";

function createInMemoryBurstDoEnv(initialNowMs = 1_000_000) {
  let state: BurstStateRow | null = null;
  const seenEvents = new Map<string, { generation: number; receivedAtMs: number }>();
  let alarmMs: number | null = null;
  let currentNowMs = initialNowMs;

  const sql: BurstSqlAdapter = {
    transaction<T>(fn: () => T): T {
      const snapshotState = state ? { ...state } : null;
      const snapshotSeen = new Map(seenEvents);
      try {
        return fn();
      } catch (error) {
        state = snapshotState;
        seenEvents.clear();
        for (const [k, v] of snapshotSeen.entries()) {
          seenEvents.set(k, v);
        }
        throw error;
      }
    },
    exec<T extends Record<string, unknown>>(query: string, ...bindings: unknown[]) {
      const normalized = query.replace(/\s+/g, " ").trim();

      if (normalized.startsWith("CREATE TABLE")) {
        return { toArray: () => [] as T[], rowsWritten: 0 };
      }

      if (normalized.startsWith("SELECT * FROM burst_state WHERE id = 1")) {
        return {
          toArray: () => (state ? ([{ ...state }] as unknown as T[]) : []),
          rowsWritten: 0
        };
      }

      if (normalized.startsWith("SELECT outbox_event_id FROM seen_events")) {
        const id = bindings[0] as string;
        const found = seenEvents.has(id);
        return {
          toArray: () =>
            found ? ([{ outbox_event_id: id }] as unknown as T[]) : [],
          rowsWritten: 0
        };
      }

      if (normalized.startsWith("INSERT OR IGNORE INTO seen_events")) {
        const [id, generation, receivedAtMs] = bindings as [string, number, number];
        if (!seenEvents.has(id)) {
          seenEvents.set(id, { generation, receivedAtMs });
          return { toArray: () => [] as T[], rowsWritten: 1 };
        }
        return { toArray: () => [] as T[], rowsWritten: 0 };
      }

      if (
        normalized.startsWith("INSERT INTO burst_state") &&
        normalized.includes("'PENDING_BURST'")
      ) {
        const [
          generation,
          burstStartedAtMs,
          scheduledReplyAtMs,
          maxWaitAtMs,
          isUrgent,
          ownerId,
          businessConnectionId,
          contactId,
          updatedAtMs
        ] = bindings as [
          number,
          number | null,
          number | null,
          number | null,
          number,
          string,
          string,
          string,
          number
        ];
        state = {
          id: 1,
          status: "PENDING_BURST",
          terminal_reason: null,
          generation,
          burst_started_at_ms: burstStartedAtMs,
          scheduled_reply_at_ms: scheduledReplyAtMs,
          max_wait_at_ms: maxWaitAtMs,
          is_urgent: isUrgent,
          owner_id: ownerId,
          business_connection_id: businessConnectionId,
          contact_id: contactId,
          updated_at_ms: updatedAtMs
        };
        return { toArray: () => [] as T[], rowsWritten: 1 };
      }

      if (
        normalized.startsWith("INSERT INTO burst_state") &&
        normalized.includes("'IDLE'")
      ) {
        const [generation, ownerId, businessConnectionId, contactId, updatedAtMs] =
          bindings as [number, string, string, string, number];
        state = {
          id: 1,
          status: "IDLE",
          terminal_reason: "CANCELLED",
          generation,
          burst_started_at_ms: null,
          scheduled_reply_at_ms: null,
          max_wait_at_ms: null,
          is_urgent: 0,
          owner_id: ownerId,
          business_connection_id: businessConnectionId,
          contact_id: contactId,
          updated_at_ms: updatedAtMs
        };
        return { toArray: () => [] as T[], rowsWritten: 1 };
      }

      if (
        normalized.startsWith(
          "UPDATE burst_state SET status = 'PROCESSING', updated_at_ms = ? WHERE id = 1 AND status = 'PENDING_BURST' AND generation = ?"
        )
      ) {
        const [updatedAtMs, expectedGen] = bindings as [number, number];
        if (
          state &&
          state.status === "PENDING_BURST" &&
          state.generation === expectedGen
        ) {
          state = { ...state, status: "PROCESSING", updated_at_ms: updatedAtMs };
          return { toArray: () => [] as T[], rowsWritten: 1 };
        }
        return { toArray: () => [] as T[], rowsWritten: 0 };
      }

      if (
        normalized.startsWith(
          "UPDATE burst_state SET status = 'PENDING_BURST', updated_at_ms = ? WHERE id = 1 AND status = 'PROCESSING' AND generation = ?"
        )
      ) {
        const [updatedAtMs, expectedGen] = bindings as [number, number];
        if (
          state &&
          state.status === "PROCESSING" &&
          state.generation === expectedGen
        ) {
          state = { ...state, status: "PENDING_BURST", updated_at_ms: updatedAtMs };
          return { toArray: () => [] as T[], rowsWritten: 1 };
        }
        return { toArray: () => [] as T[], rowsWritten: 0 };
      }

      if (
        normalized.startsWith("UPDATE burst_state SET status = 'IDLE'") &&
        (normalized.includes(
          "WHERE id = 1 AND generation = ? AND status IN ('PROCESSING', 'PENDING_BURST')"
        ) ||
          normalized.endsWith("WHERE id = 1 AND generation = ?"))
      ) {
        const [updatedAtMs, expectedGen] = bindings as [number, number];
        if (
          state &&
          state.generation === expectedGen &&
          (normalized.endsWith("WHERE id = 1 AND generation = ?") ||
            state.status === "PROCESSING" ||
            state.status === "PENDING_BURST")
        ) {
          state = {
            ...state,
            status: "IDLE",
            terminal_reason: "COMPLETED",
            burst_started_at_ms: null,
            scheduled_reply_at_ms: null,
            max_wait_at_ms: null,
            is_urgent: 0,
            updated_at_ms: updatedAtMs
          };
          return { toArray: () => [] as T[], rowsWritten: 1 };
        }
        return { toArray: () => [] as T[], rowsWritten: 0 };
      }

      if (
        normalized.startsWith("UPDATE burst_state SET status = 'IDLE'") &&
        normalized.includes("WHERE id = 1 AND status = 'PROCESSING' AND generation = ?")
      ) {
        const [updatedAtMs, expectedGen] = bindings as [number, number];
        if (
          state &&
          state.status === "PROCESSING" &&
          state.generation === expectedGen
        ) {
          state = {
            ...state,
            status: "IDLE",
            terminal_reason: null,
            burst_started_at_ms: null,
            scheduled_reply_at_ms: null,
            max_wait_at_ms: null,
            is_urgent: 0,
            updated_at_ms: updatedAtMs
          };
          return { toArray: () => [] as T[], rowsWritten: 1 };
        }
        return { toArray: () => [] as T[], rowsWritten: 0 };
      }

      if (
        normalized.startsWith("UPDATE burst_state SET status = 'IDLE'") &&
        normalized.includes("WHERE id = 1 AND generation <= ?")
      ) {
        const [updatedAtMs, maxGen] = bindings as [number, number];
        if (state && state.generation <= maxGen) {
          const terminalReason = normalized.includes("terminal_reason = 'CANCELLED'")
            ? "CANCELLED"
            : state.terminal_reason;
          state = {
            ...state,
            status: "IDLE",
            terminal_reason: terminalReason,
            updated_at_ms: updatedAtMs
          };
          return { toArray: () => [] as T[], rowsWritten: 1 };
        }
        return { toArray: () => [] as T[], rowsWritten: 0 };
      }

      throw new Error(`Unhandled SQL in test mock: ${normalized}`);
    }
  };

  const alarm: BurstAlarmAdapter = {
    getAlarm: vi.fn(async () => alarmMs),
    setAlarm: vi.fn(async (ms: number) => {
      alarmMs = ms;
    }),
    deleteAlarm: vi.fn(async () => {
      alarmMs = null;
    })
  };

  return {
    sql,
    alarm,
    getState: () => (state ? { ...state } : null),
    setRawState: (next: BurstStateRow | null) => {
      state = next;
    },
    hasSeenEvent: (id: string) => seenEvents.has(id),
    getAlarmMs: () => alarmMs,
    advanceTime: (deltaMs: number) => {
      currentNowMs += deltaMs;
    },
    nowMs: () => currentNowMs
  };
}

function makeMockBurstRepo(overrides?: Partial<BurstRepository>): BurstRepository {
  return {
    claimForProcessing: vi.fn(async () => ({
      outcome: "CLAIMED" as const,
      burstId: "burst-1",
      generation: 1,
      leaseToken: "lease-1",
      leaseUntil: new Date(Date.now() + 60_000),
      burstStartedAt: new Date(1_000_000),
      isUrgent: false
    })),
    getAuthoritativeBurstState: vi.fn(async () => ({
      outcome: "ACTIVE_PROCESSING_LEASE" as const,
      generation: 1
    })),
    validateProcessingLease: vi.fn(async () => ({
      valid: true as const,
      remainingLeaseMs: 60_000
    })),
    completeBurstProcessingAtomically: vi.fn(async () => ({
      completed: true,
      messageCount: 1
    })),
    releaseProcessingOnFailure: vi.fn(async () => ({ released: true })),
    listNonDeletedBurstMessages: vi.fn(async () => [
      {
        id: "msg-1",
        telegramMessageId: 101,
        text: "Hello",
        sentAt: new Date()
      }
    ]),
    findOverdueBursts: vi.fn(async () => []),
    recoverExpiredProcessingBursts: vi.fn(async () => []),
    listRecentConversationMessages: vi.fn(async () => []),
    ...overrides
  };
}

const baseEnqueueEvent = {
  outboxEventId: "evt-1",
  ownerId: "owner-1",
  businessConnectionId: "conn-1",
  contactId: "contact-1",
  messageId: "msg-1",
  generation: 1,
  receivedAtMs: 1_000_000,
  burstStartedAtMs: 1_000_000,
  scheduledReplyAtMs: 1_012_000,
  maxWaitAtMs: 1_045_000,
  isUrgent: false
};

describe("ChatBurstCoordinator (Phase 3A & 3A.1 Durable Object logic)", () => {
  it("deduplicates repeated outbox events and repairs missing alarm", async () => {
    const env = createInMemoryBurstDoEnv();
    const repo = makeMockBurstRepo();
    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      new AuditOnlyBurstReadyHandler(repo),
      env.nowMs
    );

    const first = await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
    expect(first).toEqual({ outcome: "ACCEPTED", deduplicated: false });
    expect(env.getAlarmMs()).toBe(1_012_000);

    const second = await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
    expect(second).toEqual({ outcome: "ACCEPTED", deduplicated: true });

    // Simulate missing alarm on duplicate delivery -> repaired before returning ACCEPTED
    await env.alarm.deleteAlarm();
    const third = await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
    expect(third).toEqual({ outcome: "ACCEPTED", deduplicated: true });
    expect(env.getAlarmMs()).toBe(1_012_000);
  });

  it("writes burst_state and seen_events atomically in one SQLite transaction", async () => {
    const env = createInMemoryBurstDoEnv();
    const repo = makeMockBurstRepo();
    const failingSql: BurstSqlAdapter = {
      transaction: env.sql.transaction.bind(env.sql),
      exec(query, ...bindings) {
        if (query.includes("INSERT OR IGNORE INTO seen_events")) {
          throw new Error("Simulated SQLite write failure");
        }
        return env.sql.exec(query, ...bindings);
      }
    };
    const coordinator = new ChatBurstCoordinator(
      failingSql,
      env.alarm,
      repo,
      new AuditOnlyBurstReadyHandler(repo),
      env.nowMs
    );

    await expect(
      coordinator.handleEnqueueContactMessage(baseEnqueueEvent)
    ).rejects.toThrow("Simulated SQLite write failure");

    // Rolled back: neither burst_state nor seen_events persisted, no alarm set
    expect(env.getState()).toBeNull();
    expect(env.hasSeenEvent("evt-1")).toBe(false);
    expect(env.getAlarmMs()).toBeNull();
  });

  it("never regresses PROCESSING or resurrects completed IDLE on duplicate enqueue", async () => {
    const env = createInMemoryBurstDoEnv();
    const repo = makeMockBurstRepo();
    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      new AuditOnlyBurstReadyHandler(repo),
      env.nowMs
    );

    await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
    env.setRawState({
      ...env.getState()!,
      status: "PROCESSING"
    });

    const dupWhileProcessing = await coordinator.handleEnqueueContactMessage(
      baseEnqueueEvent
    );
    expect(dupWhileProcessing.deduplicated).toBe(true);
    expect(env.getState()?.status).toBe("PROCESSING");

    // Complete burst -> IDLE with terminal_reason = COMPLETED
    env.setRawState({
      ...env.getState()!,
      status: "IDLE",
      terminal_reason: "COMPLETED"
    });

    const dupAfterCompleted = await coordinator.handleEnqueueContactMessage(
      baseEnqueueEvent
    );
    expect(dupAfterCompleted.deduplicated).toBe(true);
    expect(env.getState()?.status).toBe("IDLE");
  });

  it("never overwrites a newer generation with an older enqueue, cancel, or recover", async () => {
    const env = createInMemoryBurstDoEnv();
    const repo = makeMockBurstRepo();
    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      new AuditOnlyBurstReadyHandler(repo),
      env.nowMs
    );

    await coordinator.handleEnqueueContactMessage({
      ...baseEnqueueEvent,
      outboxEventId: "evt-2",
      generation: 3,
      scheduledReplyAtMs: 1_020_000
    });

    const staleEnqueue = await coordinator.handleEnqueueContactMessage({
      ...baseEnqueueEvent,
      outboxEventId: "evt-1",
      generation: 2,
      scheduledReplyAtMs: 1_010_000
    });
    expect(staleEnqueue.deduplicated).toBe(true);
    expect(env.getState()?.generation).toBe(3);
    expect(env.getAlarmMs()).toBe(1_020_000);

    await coordinator.handleCancel({
      outboxEventId: "evt-cancel",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      generation: 2,
      cancelledAtMs: 1_005_000
    });
    expect(env.getState()?.status).toBe("PENDING_BURST");
    expect(env.getState()?.generation).toBe(3);

    await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 2,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_008_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: false
    });
    expect(env.getState()?.generation).toBe(3);
    expect(env.getAlarmMs()).toBe(1_020_000);
  });

  it("restores same-generation local PROCESSING from authoritative PG recovery and repairs alarm", async () => {
    const env = createInMemoryBurstDoEnv();
    const repo = makeMockBurstRepo();
    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      new AuditOnlyBurstReadyHandler(repo),
      env.nowMs
    );

    await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
    await env.alarm.deleteAlarm();
    env.setRawState({
      ...env.getState()!,
      status: "PROCESSING"
    });

    // 1. Same-generation recovery restores PROCESSING -> PENDING_BURST and repairs alarm
    const rec1 = await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_012_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: false
    });
    expect(rec1).toEqual({ outcome: "ACCEPTED", deduplicated: false });
    expect(env.getState()?.status).toBe("PENDING_BURST");
    expect(env.getState()?.generation).toBe(1);
    expect(env.getAlarmMs()).toBe(1_012_000);

    // 2. Duplicate recovery remains idempotent
    const rec2 = await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_012_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: false
    });
    expect(rec2).toEqual({ outcome: "ACCEPTED", deduplicated: true });

    // 3. Recovery followed by alarm execution results in one successful PG claim
    await coordinator.handleAlarm();
    expect(repo.claimForProcessing).toHaveBeenCalledTimes(1);
    expect(env.getState()?.status).toBe("IDLE");
    expect(env.getState()?.terminal_reason).toBe("COMPLETED");

    // 4. Already completed state is NOT resurrected by stale recovery at same generation
    await env.alarm.deleteAlarm();
    const recAfterComplete = await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_012_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: false
    });
    expect(recAfterComplete.deduplicated).toBe(true);
    expect(env.getState()?.status).toBe("IDLE");
    expect(env.getAlarmMs()).toBeNull();
  });

  it("does not resurrect cancelled bursts on same-generation recovery, but accepts higher-generation recovery", async () => {
    const env = createInMemoryBurstDoEnv();
    const repo = makeMockBurstRepo();
    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      new AuditOnlyBurstReadyHandler(repo),
      env.nowMs
    );

    await coordinator.handleCancel({
      outboxEventId: "evt-cancel-2",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      generation: 2,
      cancelledAtMs: 1_005_000
    });
    expect(env.getState()?.status).toBe("IDLE");

    // Same-generation recovery must not resurrect a cancelled burst
    await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 2,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_015_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: true
    });
    expect(env.getState()?.status).toBe("IDLE");
    expect(env.getAlarmMs()).toBeNull();

    // Higher-generation recovery supersedes older local state safely
    await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 3,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_018_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: true
    });
    expect(env.getState()?.status).toBe("PENDING_BURST");
    expect(env.getState()?.generation).toBe(3);
    expect(env.getAlarmMs()).toBe(1_018_000);
  });

  it("reconciles existing alarm timestamps on handleRecover without unnecessary writes when already correct", async () => {
    const env = createInMemoryBurstDoEnv();
    const repo = makeMockBurstRepo();
    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      new AuditOnlyBurstReadyHandler(repo),
      env.nowMs
    );

    await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
    expect(env.getAlarmMs()).toBe(1_012_000);
    vi.mocked(env.alarm.setAlarm).mockClear();

    // 1. Existing alarm is already correct -> no unnecessary setAlarm()
    const correctRes = await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_012_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: false
    });
    expect(correctRes).toEqual({ outcome: "ACCEPTED", deduplicated: true });
    expect(env.alarm.setAlarm).not.toHaveBeenCalled();

    // 2. Existing alarm is too early -> corrected to authoritative timestamp
    await env.alarm.setAlarm(1_005_000);
    vi.mocked(env.alarm.setAlarm).mockClear();
    const earlyRes = await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_012_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: false
    });
    expect(earlyRes).toEqual({ outcome: "ACCEPTED", deduplicated: false });
    expect(env.alarm.setAlarm).toHaveBeenCalledWith(1_012_000);
    expect(env.getAlarmMs()).toBe(1_012_000);

    // 3. Existing alarm is too late -> corrected to authoritative timestamp (also respects maxWaitAtMs)
    await env.alarm.setAlarm(1_050_000);
    vi.mocked(env.alarm.setAlarm).mockClear();
    const lateRes = await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_012_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: false
    });
    expect(lateRes).toEqual({ outcome: "ACCEPTED", deduplicated: false });
    expect(env.alarm.setAlarm).toHaveBeenCalledWith(1_012_000);
    expect(env.getAlarmMs()).toBe(1_012_000);

    // 4. Missing alarm -> recreated
    await env.alarm.deleteAlarm();
    vi.mocked(env.alarm.setAlarm).mockClear();
    const missingRes = await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_012_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: false
    });
    expect(missingRes).toEqual({ outcome: "ACCEPTED", deduplicated: false });
    expect(env.alarm.setAlarm).toHaveBeenCalledWith(1_012_000);
    expect(env.getAlarmMs()).toBe(1_012_000);
  });

  it("releases PG processing lease on local DO generation race after PG claim", async () => {
    const env = createInMemoryBurstDoEnv();
    const handlerMock = {
      handle: vi.fn(async () => ({ outcome: "COMPLETED" as const, messageCount: 1 }))
    };

    let coordinator!: ChatBurstCoordinator;
    const repo = makeMockBurstRepo({
      claimForProcessing: vi.fn(async () => {
        await coordinator.handleEnqueueContactMessage({
          ...baseEnqueueEvent,
          outboxEventId: "evt-2",
          generation: 2,
          scheduledReplyAtMs: 1_024_000
        });
        return {
          outcome: "CLAIMED" as const,
          burstId: "burst-1",
          generation: 1,
          leaseToken: "lease-1",
          leaseUntil: new Date(1_060_000),
          burstStartedAt: new Date(1_000_000),
          isUrgent: false
        };
      })
    });

    coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      handlerMock,
      env.nowMs
    );

    await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
    await coordinator.handleAlarm();

    expect(handlerMock.handle).not.toHaveBeenCalled();
    expect(repo.releaseProcessingOnFailure).toHaveBeenCalledWith({
      burstId: "burst-1",
      expectedGeneration: 1,
      leaseToken: "lease-1"
    });
    expect(env.getState()?.generation).toBe(2);
    expect(env.getState()?.status).toBe("PENDING_BURST");
  });

  it("releases PG processing lease and rethrows original error when handler throws", async () => {
    const env = createInMemoryBurstDoEnv();
    const repo = makeMockBurstRepo();
    const failingHandler = {
      handle: vi.fn(async () => {
        throw new Error("Audit DB timeout");
      })
    };

    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      failingHandler,
      env.nowMs
    );

    await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
    await expect(coordinator.handleAlarm()).rejects.toThrow("Audit DB timeout");

    expect(repo.releaseProcessingOnFailure).toHaveBeenCalledWith({
      burstId: "burst-1",
      expectedGeneration: 1,
      leaseToken: expect.any(String)
    });
    expect(repo.completeBurstProcessingAtomically).not.toHaveBeenCalled();
    expect(env.getState()?.status).toBe("PENDING_BURST");
  });

  it("aborts AuditOnlyBurstReadyHandler when PG advances to G+1 before outbox event reaches DO", async () => {
    const env = createInMemoryBurstDoEnv();
    const repo = makeMockBurstRepo({
      validateProcessingLease: vi.fn(async () => ({ valid: false as const }))
    });
    const handler = new AuditOnlyBurstReadyHandler(repo);
    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      handler,
      env.nowMs
    );

    await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
    await coordinator.handleAlarm();

    expect(repo.validateProcessingLease).toHaveBeenCalledTimes(1);
    expect(repo.listNonDeletedBurstMessages).not.toHaveBeenCalled();
    expect(repo.completeBurstProcessingAtomically).not.toHaveBeenCalled();
  });

  it("writes 0 audit logs if PG advances to G+1 after validation but before atomic completion", async () => {
    const repo = makeMockBurstRepo({
      validateProcessingLease: vi.fn(async () => ({
        valid: true as const,
        remainingLeaseMs: 60_000
      })),
      completeBurstProcessingAtomically: vi.fn(async () => ({
        completed: false,
        messageCount: 0
      }))
    });
    const handler = new AuditOnlyBurstReadyHandler(repo);
    const result = await handler.handle({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      leaseToken: "lease-1",
      burstStartedAtMs: 1_000_000,
      isUrgent: false
    });

    expect(result).toEqual({ outcome: "SUPERSEDED", messageCount: 0 });
  });

  it("selects audit messages by burstId and expectedGeneration without timestamp rounding", async () => {
    const repo = makeMockBurstRepo();
    const handler = new AuditOnlyBurstReadyHandler(repo);

    await handler.handle({
      burstId: "burst-1",
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 2,
      leaseToken: "lease-2",
      burstStartedAtMs: 1_700_000_000_450,
      isUrgent: false
    });

    expect(repo.listNonDeletedBurstMessages).toHaveBeenCalledWith({
      burstId: "burst-1",
      expectedGeneration: 2
    });
  });

  it.each<{
    label: string;
    claimResult: BurstClaimResult;
    expectedStatus: string;
    expectAlarmPresent: boolean;
  }>([
    {
      label: "ALREADY_PROCESSING converges local state to PROCESSING and clears redundant alarm",
      claimResult: {
        outcome: "ALREADY_PROCESSING",
        generation: 1,
        leaseUntil: new Date(1_060_000),
        remainingLeaseMs: 60_000
      },
      expectedStatus: "PROCESSING",
      expectAlarmPresent: false
    },
    {
      label: "RECOVERY_REQUIRED preserves local state for Cron recovery",
      claimResult: {
        outcome: "RECOVERY_REQUIRED",
        generation: 1,
        leaseUntil: new Date(900_000)
      },
      expectedStatus: "PENDING_BURST",
      expectAlarmPresent: true
    },
    {
      label: "INELIGIBLE clears local state and deletes alarm",
      claimResult: { outcome: "INELIGIBLE", reason: "outside_24h_window" },
      expectedStatus: "IDLE",
      expectAlarmPresent: false
    },
    {
      label: "NOT_PENDING clears local state and deletes alarm",
      claimResult: { outcome: "NOT_PENDING", status: "IDLE" },
      expectedStatus: "IDLE",
      expectAlarmPresent: false
    },
    {
      label: "RETRYABLE_CONFLICT schedules short backoff alarm",
      claimResult: { outcome: "RETRYABLE_CONFLICT", reason: "concurrent_claim_lost" },
      expectedStatus: "PENDING_BURST",
      expectAlarmPresent: true
    },
    {
      label: "INTERNAL_STATE_ERROR preserves local state and does not delete alarm",
      claimResult: { outcome: "INTERNAL_STATE_ERROR", reason: "db_generation_0_lt_expected_1" },
      expectedStatus: "PENDING_BURST",
      expectAlarmPresent: true
    }
  ])("handles claim outcome: $label", async ({ claimResult, expectedStatus, expectAlarmPresent }) => {
    const env = createInMemoryBurstDoEnv();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const handlerMock = { handle: vi.fn(async () => ({ outcome: "COMPLETED" as const, messageCount: 0 })) };
    const repo = makeMockBurstRepo({
      claimForProcessing: vi.fn(async () => claimResult)
    });

    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      handlerMock,
      env.nowMs
    );

    await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
    await coordinator.handleAlarm();

    expect(handlerMock.handle).not.toHaveBeenCalled();
    expect(env.getState()?.status).toBe(expectedStatus);
    expect(env.getAlarmMs() !== null).toBe(expectAlarmPresent);
    errorSpy.mockRestore();
  });

  it("recovers stalled handler past lease expiry even while in-memory lease tracker is still set", async () => {
    const env = createInMemoryBurstDoEnv(1_000_000);
    let pgStatus: "PENDING_BURST" | "PROCESSING" | "IDLE" = "PENDING_BURST";
    let pgLeaseToken: string | null = null;
    let pgLeaseUntilMs = 0;

    let releaseStalledHandler!: () => void;
    let notifyStalledStarted!: () => void;
    const onStalledStarted = new Promise<void>((resolve) => {
      notifyStalledStarted = resolve;
    });
    let callNum = 0;

    const repo = makeMockBurstRepo({
      getAuthoritativeBurstState: vi.fn(async () => {
        if (pgStatus === "IDLE") {
          return { outcome: "TERMINAL_OR_MISSING" as const, status: "IDLE" as const };
        }
        if (pgStatus === "PENDING_BURST") {
          return { outcome: "PENDING_BURST" as const, generation: 1 };
        }
        return env.nowMs() < pgLeaseUntilMs
          ? { outcome: "ACTIVE_PROCESSING_LEASE" as const, generation: 1 }
          : { outcome: "EXPIRED_PROCESSING_LEASE" as const, generation: 1 };
      }),
      claimForProcessing: vi.fn(async ({ leaseToken }) => {
        if (pgStatus === "PROCESSING" && env.nowMs() < pgLeaseUntilMs) {
          return {
            outcome: "ALREADY_PROCESSING" as const,
            generation: 1,
            leaseUntil: new Date(pgLeaseUntilMs),
            remainingLeaseMs: Math.max(0, pgLeaseUntilMs - env.nowMs())
          };
        }
        if (pgStatus === "PROCESSING" && env.nowMs() >= pgLeaseUntilMs) {
          return {
            outcome: "RECOVERY_REQUIRED" as const,
            generation: 1,
            leaseUntil: new Date(pgLeaseUntilMs)
          };
        }
        if (pgStatus === "IDLE") {
          return { outcome: "NOT_PENDING" as const, status: "IDLE" as const };
        }
        pgStatus = "PROCESSING";
        pgLeaseToken = leaseToken;
        pgLeaseUntilMs = env.nowMs() + 60_000;
        return {
          outcome: "CLAIMED" as const,
          burstId: "burst-1",
          generation: 1,
          leaseToken,
          leaseUntil: new Date(pgLeaseUntilMs),
          burstStartedAt: new Date(1_000_000),
          isUrgent: false
        };
      }),
      completeBurstProcessingAtomically: vi.fn(async ({ leaseToken }) => {
        if (
          pgStatus === "PROCESSING" &&
          pgLeaseToken === leaseToken &&
          env.nowMs() < pgLeaseUntilMs
        ) {
          pgStatus = "IDLE";
          pgLeaseToken = null;
          return { completed: true, messageCount: 1 };
        }
        return { completed: false, messageCount: 0 };
      })
    });

    const handler = {
      handle: vi.fn(async (ctx) => {
        callNum += 1;
        if (callNum === 1) {
          notifyStalledStarted();
          await new Promise<void>((resolve) => {
            releaseStalledHandler = resolve;
          });
        }
        const res = await repo.completeBurstProcessingAtomically({
          burstId: ctx.burstId,
          ownerId: ctx.ownerId,
          businessConnectionId: ctx.businessConnectionId,
          contactId: ctx.contactId,
          expectedGeneration: ctx.expectedGeneration,
          leaseToken: ctx.leaseToken,
          auditMetadata: { messageCount: 1 }
        });
        return {
          outcome: res.completed ? ("COMPLETED" as const) : ("SUPERSEDED" as const),
          messageCount: res.messageCount
        };
      })
    };

    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      handler,
      env.nowMs
    );

    await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
    const stalledAlarmPromise = coordinator.handleAlarm();
    await onStalledStarted;

    // 1. Delayed recovery BEFORE lease expiry is ignored
    const earlyRec = await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_012_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: false
    });
    expect(earlyRec.deduplicated).toBe(true);
    expect(env.getState()?.status).toBe("PROCESSING");

    // 2. Advance past 60s lease expiry; Cron recovers PG and calls handleRecover(1)
    env.advanceTime(65_000);
    pgStatus = "PENDING_BURST";
    pgLeaseToken = null;

    const expiredRec = await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_012_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: false
    });
    expect(expiredRec).toEqual({ outcome: "ACCEPTED", deduplicated: false });
    expect(env.getState()?.status).toBe("PENDING_BURST");
    expect(env.getAlarmMs()).toBe(1_012_000);

    // 3. New alarm claims with fresh lease and completes generation 1
    await coordinator.handleAlarm();
    expect(pgStatus).toBe("IDLE");
    expect(env.getState()?.status).toBe("IDLE");
    expect(env.getState()?.terminal_reason).toBe("COMPLETED");
    expect(env.getAlarmMs()).toBeNull();

    // 4. Stalled handler finally resolves as SUPERSEDED without clobbering COMPLETED
    releaseStalledHandler();
    await stalledAlarmPromise;
    expect(env.getState()?.status).toBe("IDLE");
    expect(env.getState()?.terminal_reason).toBe("COMPLETED");
    expect(env.getAlarmMs()).toBeNull();
  });

  it("preserves Cron recovery state and alarm when stale ALREADY_PROCESSING resumes after lease expiry", async () => {
    const env = createInMemoryBurstDoEnv(1_000_000);
    let releaseAlreadyClaim!: () => void;
    let notifyAlreadyClaimed!: () => void;
    const onAlreadyClaimed = new Promise<void>((resolve) => {
      notifyAlreadyClaimed = resolve;
    });

    let claimStep = 0;
    const repo = makeMockBurstRepo({
      claimForProcessing: vi.fn(async ({ leaseToken }) => {
        claimStep += 1;
        if (claimStep === 1) {
          // Stale ALREADY_PROCESSING snapshot returned after barrier releases
          notifyAlreadyClaimed();
          await new Promise<void>((resolve) => {
            releaseAlreadyClaim = resolve;
          });
          return {
            outcome: "ALREADY_PROCESSING" as const,
            generation: 1,
            leaseUntil: new Date(1_060_000),
            remainingLeaseMs: 60_000
          };
        }
        return {
          outcome: "CLAIMED" as const,
          burstId: "burst-1",
          generation: 1,
          leaseToken,
          leaseUntil: new Date(env.nowMs() + 60_000),
          burstStartedAt: new Date(1_000_000),
          isUrgent: false
        };
      })
    });

    const handler = {
      handle: vi.fn(async () => ({ outcome: "COMPLETED" as const, messageCount: 1 }))
    };

    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      handler,
      env.nowMs
    );

    await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);

    // 1. Alarm 2 starts and receives ALREADY_PROCESSING snapshot, paused before local SQLite update
    const alarm2Promise = coordinator.handleAlarm();
    await onAlreadyClaimed;

    // 2. Lease expires and Cron calls handleRecover(1) restoring PENDING_BURST + new alarm
    env.advanceTime(65_000);
    await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_065_000,
      maxWaitAtMs: 1_065_000,
      isUrgent: false
    });
    expect(env.getState()?.status).toBe("PENDING_BURST");
    expect(env.getAlarmMs()).toBe(1_065_000);

    // 3. Alarm 2 resumes -> must NOT revert PENDING_BURST to PROCESSING or delete recovery alarm
    releaseAlreadyClaim();
    await alarm2Promise;
    expect(handler.handle).not.toHaveBeenCalled();
    expect(env.getState()?.status).toBe("PENDING_BURST");
    expect(env.getAlarmMs()).toBe(1_065_000);

    // 4. Fresh alarm claims and completes cleanly
    await coordinator.handleAlarm();
    expect(handler.handle).toHaveBeenCalledTimes(1);
    expect(env.getState()?.status).toBe("IDLE");
    expect(env.getAlarmMs()).toBeNull();
  });

  it("does not overwrite G2 alarm or resurrect cancelled burst when G1 handleRecover pauses at getAlarm", async () => {
    // Case A: G1 recovery paused at getAlarm while G2 enqueue commits
    {
      const env = createInMemoryBurstDoEnv(1_000_000);
      let releaseGetAlarm!: () => void;
      let notifyGetAlarmPaused!: () => void;
      const onGetAlarmPaused = new Promise<void>((resolve) => {
        notifyGetAlarmPaused = resolve;
      });
      let pauseNextGetAlarm = false;

      const gatedAlarm: BurstAlarmAdapter = {
        getAlarm: vi.fn(async () => {
          if (pauseNextGetAlarm) {
            pauseNextGetAlarm = false;
            notifyGetAlarmPaused();
            await new Promise<void>((resolve) => {
              releaseGetAlarm = resolve;
            });
          }
          return env.alarm.getAlarm();
        }),
        setAlarm: (ms) => env.alarm.setAlarm(ms),
        deleteAlarm: () => env.alarm.deleteAlarm()
      };

      const repo = makeMockBurstRepo();
      const coordinator = new ChatBurstCoordinator(
        env.sql,
        gatedAlarm,
        repo,
        new AuditOnlyBurstReadyHandler(repo),
        env.nowMs
      );

      await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
      pauseNextGetAlarm = true;
      const rec1Promise = coordinator.handleRecover({
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        expectedGeneration: 1,
        burstStartedAtMs: 1_000_000,
        scheduledReplyAtMs: 1_015_000,
        maxWaitAtMs: 1_045_000,
        isUrgent: false
      });

      await onGetAlarmPaused;
      await coordinator.handleEnqueueContactMessage({
        ...baseEnqueueEvent,
        outboxEventId: "evt-2",
        generation: 2,
        scheduledReplyAtMs: 1_030_000
      });
      expect(env.getAlarmMs()).toBe(1_030_000);

      releaseGetAlarm();
      await rec1Promise;
      expect(env.getState()?.generation).toBe(2);
      expect(env.getAlarmMs()).toBe(1_030_000);
    }

    // Case B: G1 recovery paused at getAlarm while cancellation commits
    {
      const env = createInMemoryBurstDoEnv(1_000_000);
      let releaseGetAlarm!: () => void;
      let notifyGetAlarmPaused!: () => void;
      const onGetAlarmPaused = new Promise<void>((resolve) => {
        notifyGetAlarmPaused = resolve;
      });
      let pauseNextGetAlarm = false;

      const gatedAlarm: BurstAlarmAdapter = {
        getAlarm: vi.fn(async () => {
          if (pauseNextGetAlarm) {
            pauseNextGetAlarm = false;
            notifyGetAlarmPaused();
            await new Promise<void>((resolve) => {
              releaseGetAlarm = resolve;
            });
          }
          return env.alarm.getAlarm();
        }),
        setAlarm: (ms) => env.alarm.setAlarm(ms),
        deleteAlarm: () => env.alarm.deleteAlarm()
      };

      const repo = makeMockBurstRepo();
      const coordinator = new ChatBurstCoordinator(
        env.sql,
        gatedAlarm,
        repo,
        new AuditOnlyBurstReadyHandler(repo),
        env.nowMs
      );

      await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
      pauseNextGetAlarm = true;
      const rec1Promise = coordinator.handleRecover({
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        expectedGeneration: 1,
        burstStartedAtMs: 1_000_000,
        scheduledReplyAtMs: 1_015_000,
        maxWaitAtMs: 1_045_000,
        isUrgent: false
      });

      await onGetAlarmPaused;
      await coordinator.handleCancel({
        outboxEventId: "evt-cancel-2",
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        generation: 2,
        cancelledAtMs: 1_005_000
      });
      expect(env.getAlarmMs()).toBeNull();

      releaseGetAlarm();
      await rec1Promise;
      expect(env.getState()?.status).toBe("IDLE");
      expect(env.getAlarmMs()).toBeNull();
    }
  });

  it("simulates DO eviction/restart with a second coordinator sharing persisted SQLite and alarm state", async () => {
    const env = createInMemoryBurstDoEnv(1_000_000);
    let releaseHandler!: () => void;
    let notifyStarted!: () => void;
    const onStarted = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });

    const repo1 = makeMockBurstRepo();
    const coordinator1 = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo1,
      {
        handle: vi.fn(async () => {
          notifyStarted();
          await new Promise<void>((resolve) => {
            releaseHandler = resolve;
          });
          return { outcome: "SUPERSEDED" as const, messageCount: 0 };
        })
      },
      env.nowMs
    );

    await coordinator1.handleEnqueueContactMessage(baseEnqueueEvent);
    const pending1 = coordinator1.handleAlarm();
    await onStarted;
    expect(env.getState()?.status).toBe("PROCESSING");

    // Simulate DO eviction: fresh coordinator2 instance with null in-memory tracker sharing persisted sql/alarm
    const repo2 = makeMockBurstRepo();
    const coordinator2 = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo2,
      new AuditOnlyBurstReadyHandler(repo2),
      env.nowMs
    );

    env.advanceTime(65_000);
    const rec = await coordinator2.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_012_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: false
    });
    expect(rec).toEqual({ outcome: "ACCEPTED", deduplicated: false });
    expect(env.getState()?.status).toBe("PENDING_BURST");

    await coordinator2.handleAlarm();
    expect(env.getState()?.status).toBe("IDLE");
    expect(env.getState()?.terminal_reason).toBe("COMPLETED");
    expect(env.getAlarmMs()).toBeNull();

    releaseHandler();
    await pending1;
  });

  it("ignores stale recovery when a newer generation arrives during recovery and allows recovery after handler failure", async () => {
    const env = createInMemoryBurstDoEnv();
    let shouldFail = true;
    const repo = makeMockBurstRepo();
    const handler = {
      handle: vi.fn(async () => {
        if (shouldFail) {
          throw new Error("Transient failure");
        }
        return { outcome: "COMPLETED" as const, messageCount: 1 };
      })
    };

    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      handler,
      env.nowMs
    );

    // 1. Handler fails -> PG lease released, local state reset to PENDING_BURST, safely recoverable
    await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
    await expect(coordinator.handleAlarm()).rejects.toThrow("Transient failure");
    expect(repo.releaseProcessingOnFailure).toHaveBeenCalledTimes(1);
    expect(env.getState()?.status).toBe("PENDING_BURST");

    // 2. Subsequent recovery + alarm succeeds
    shouldFail = false;
    await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_015_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: false
    });
    expect(env.getAlarmMs()).toBe(1_015_000);
    await coordinator.handleAlarm();
    expect(env.getState()?.status).toBe("IDLE");
    expect(env.getAlarmMs()).toBeNull();

    // 3. Newer generation 2 arrives -> stale generation 1 recovery is rejected
    await coordinator.handleEnqueueContactMessage({
      ...baseEnqueueEvent,
      outboxEventId: "evt-2",
      generation: 2,
      scheduledReplyAtMs: 1_030_000
    });
    await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      burstStartedAtMs: 1_000_000,
      scheduledReplyAtMs: 1_012_000,
      maxWaitAtMs: 1_045_000,
      isUrgent: false
    });
    expect(env.getState()?.generation).toBe(2);
    expect(env.getAlarmMs()).toBe(1_030_000);
  });

  it("defers to PostgreSQL clock authority when Worker clock is 30s ahead or 30s behind", async () => {
    // 1. Worker clock is 30s AHEAD of PG (Worker=1_070_000 > leaseUntil=1_060_000),
    //    but PG still reports ACTIVE_PROCESSING_LEASE -> handleRecover must preserve PROCESSING!
    {
      const env = createInMemoryBurstDoEnv(1_000_000);
      let releaseHandler!: () => void;
      let notifyStarted!: () => void;
      const onStarted = new Promise<void>((r) => {
        notifyStarted = r;
      });

      const repo = makeMockBurstRepo({
        getAuthoritativeBurstState: vi.fn(async () => ({
          outcome: "ACTIVE_PROCESSING_LEASE" as const,
          generation: 1
        }))
      });
      const coordinator = new ChatBurstCoordinator(
        env.sql,
        env.alarm,
        repo,
        {
          handle: vi.fn(async () => {
            notifyStarted();
            await new Promise<void>((r) => {
              releaseHandler = r;
            });
            return { outcome: "COMPLETED" as const, messageCount: 1 };
          })
        },
        env.nowMs
      );

      await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
      const p = coordinator.handleAlarm();
      await onStarted;

      // Advance Worker clock +70s (30s ahead of PG's 40s elapsed) -> past local 60s leaseUntil
      env.advanceTime(70_000);
      const rec = await coordinator.handleRecover({
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        expectedGeneration: 1,
        burstStartedAtMs: 1_000_000,
        scheduledReplyAtMs: 1_012_000,
        maxWaitAtMs: 1_045_000,
        isUrgent: false
      });

      expect(rec).toEqual({ outcome: "ACCEPTED", deduplicated: true });
      expect(env.getState()?.status).toBe("PROCESSING");
      expect(repo.getAuthoritativeBurstState).toHaveBeenCalledTimes(1);

      releaseHandler();
      await p;
    }

    // 2. Worker clock is 30s BEHIND PG (Worker=1_035_000 < leaseUntil=1_060_000),
    //    but PG already recovered expired lease to PENDING_BURST -> handleRecover must restore PENDING_BURST!
    {
      const env = createInMemoryBurstDoEnv(1_000_000);
      let releaseHandler!: () => void;
      let notifyStarted!: () => void;
      const onStarted = new Promise<void>((r) => {
        notifyStarted = r;
      });

      const repo = makeMockBurstRepo({
        getAuthoritativeBurstState: vi.fn(async () => ({
          outcome: "PENDING_BURST" as const,
          generation: 1
        }))
      });
      const coordinator = new ChatBurstCoordinator(
        env.sql,
        env.alarm,
        repo,
        {
          handle: vi.fn(async () => {
            notifyStarted();
            await new Promise<void>((r) => {
              releaseHandler = r;
            });
            return { outcome: "SUPERSEDED" as const, messageCount: 0 };
          })
        },
        env.nowMs
      );

      await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
      const p = coordinator.handleAlarm();
      await onStarted;

      // Worker clock only at +35s (behind PG's 65s)
      env.advanceTime(35_000);
      const rec = await coordinator.handleRecover({
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        expectedGeneration: 1,
        burstStartedAtMs: 1_000_000,
        scheduledReplyAtMs: 1_012_000,
        maxWaitAtMs: 1_045_000,
        isUrgent: false
      });

      expect(rec).toEqual({ outcome: "ACCEPTED", deduplicated: false });
      expect(env.getState()?.status).toBe("PENDING_BURST");
      expect(env.getAlarmMs()).toBe(1_012_000);

      releaseHandler();
      await p;
    }
  });

  it("handles SUPERSEDED, TERMINAL_OR_MISSING, and DB failure safely during authoritative revalidation", async () => {
    // 1. PG reports SUPERSEDED -> local state becomes IDLE without arming alarm
    {
      const env = createInMemoryBurstDoEnv();
      let releaseHandler!: () => void;
      let notifyStarted!: () => void;
      const onStarted = new Promise<void>((r) => {
        notifyStarted = r;
      });
      const repo = makeMockBurstRepo({
        getAuthoritativeBurstState: vi.fn(async () => ({
          outcome: "SUPERSEDED" as const,
          currentGeneration: 2,
          status: "PENDING_BURST" as const
        }))
      });
      const coordinator = new ChatBurstCoordinator(
        env.sql,
        env.alarm,
        repo,
        {
          handle: vi.fn(async () => {
            notifyStarted();
            await new Promise<void>((r) => {
              releaseHandler = r;
            });
            return { outcome: "SUPERSEDED" as const, messageCount: 0 };
          })
        },
        env.nowMs
      );
      await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
      const p = coordinator.handleAlarm();
      await onStarted;

      await coordinator.handleRecover({
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        expectedGeneration: 1,
        burstStartedAtMs: 1_000_000,
        scheduledReplyAtMs: 1_012_000,
        maxWaitAtMs: 1_045_000,
        isUrgent: false
      });
      expect(env.getState()?.status).toBe("IDLE");
      // handleRecover did not arm a new alarm for superseded generation 1
      expect(env.alarm.setAlarm).toHaveBeenCalledTimes(1);
      releaseHandler();
      await p;
    }

    // 2. PG reports TERMINAL_OR_MISSING -> transitions to IDLE (COMPLETED), deletes alarm, never resurrects
    {
      const env = createInMemoryBurstDoEnv();
      let releaseHandler!: () => void;
      let notifyStarted!: () => void;
      const onStarted = new Promise<void>((r) => {
        notifyStarted = r;
      });
      const repo = makeMockBurstRepo({
        getAuthoritativeBurstState: vi.fn(async () => ({
          outcome: "TERMINAL_OR_MISSING" as const,
          status: "IDLE" as const
        }))
      });
      const coordinator = new ChatBurstCoordinator(
        env.sql,
        env.alarm,
        repo,
        {
          handle: vi.fn(async () => {
            notifyStarted();
            await new Promise<void>((r) => {
              releaseHandler = r;
            });
            return { outcome: "COMPLETED" as const, messageCount: 1 };
          })
        },
        env.nowMs
      );
      await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
      const p = coordinator.handleAlarm();
      await onStarted;

      await coordinator.handleRecover({
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        expectedGeneration: 1,
        burstStartedAtMs: 1_000_000,
        scheduledReplyAtMs: 1_012_000,
        maxWaitAtMs: 1_045_000,
        isUrgent: false
      });
      expect(env.getState()?.status).toBe("IDLE");
      expect(env.getState()?.terminal_reason).toBe("COMPLETED");
      expect(env.getAlarmMs()).toBeNull();
      releaseHandler();
      await p;
    }

    // 3. PG unavailable -> throws safely so Cron retries without guessing
    {
      const env = createInMemoryBurstDoEnv();
      let releaseHandler!: () => void;
      let notifyStarted!: () => void;
      const onStarted = new Promise<void>((r) => {
        notifyStarted = r;
      });
      const repo = makeMockBurstRepo({
        getAuthoritativeBurstState: vi.fn(async () => {
          throw new Error("Neon connection timeout");
        })
      });
      const coordinator = new ChatBurstCoordinator(
        env.sql,
        env.alarm,
        repo,
        {
          handle: vi.fn(async () => {
            notifyStarted();
            await new Promise<void>((r) => {
              releaseHandler = r;
            });
            return { outcome: "COMPLETED" as const, messageCount: 1 };
          })
        },
        env.nowMs
      );
      await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
      const p = coordinator.handleAlarm();
      await onStarted;

      await expect(
        coordinator.handleRecover({
          ownerId: "owner-1",
          businessConnectionId: "conn-1",
          contactId: "contact-1",
          expectedGeneration: 1,
          burstStartedAtMs: 1_000_000,
          scheduledReplyAtMs: 1_012_000,
          maxWaitAtMs: 1_045_000,
          isUrgent: false
        })
      ).rejects.toThrow("Neon connection timeout");
      expect(env.getState()?.status).toBe("PROCESSING");
      releaseHandler();
      await p;
    }
  });

  it("preserves PENDING_BURST and recovery alarm when ALREADY_PROCESSING remainingLeaseMs expires during network transit", async () => {
    const env = createInMemoryBurstDoEnv(1_000_000);
    let monoNowMs = 10_000;
    const perfSpy = vi.spyOn(performance, "now").mockImplementation(() => monoNowMs);

    try {
      let step = 0;
      const repo = makeMockBurstRepo({
        claimForProcessing: vi.fn(async ({ leaseToken }) => {
          step += 1;
          if (step === 1) {
            // Simulate 60ms network transit consuming a 50ms remainingLeaseMs
            monoNowMs += 60;
            return {
              outcome: "ALREADY_PROCESSING" as const,
              generation: 1,
              leaseUntil: new Date(1_000_050),
              remainingLeaseMs: 50
            };
          }
          return {
            outcome: "CLAIMED" as const,
            burstId: "burst-1",
            generation: 1,
            leaseToken,
            leaseUntil: new Date(1_060_060),
            burstStartedAt: new Date(1_000_000),
            isUrgent: false
          };
        })
      });

      const handler = new AuditOnlyBurstReadyHandler(repo);
      const coordinator = new ChatBurstCoordinator(
        env.sql,
        env.alarm,
        repo,
        handler,
        env.nowMs
      );

      await coordinator.handleEnqueueContactMessage(baseEnqueueEvent);
      expect(env.getState()?.status).toBe("PENDING_BURST");
      expect(env.getAlarmMs()).toBe(1_012_000);

      // 1. Stale ALREADY_PROCESSING whose 50ms lease expired during 60ms transit:
      //    must NOT regress PENDING_BURST to PROCESSING or delete the recovery alarm
      await coordinator.handleAlarm();
      expect(env.getState()?.status).toBe("PENDING_BURST");
      expect(env.getAlarmMs()).toBe(1_012_000);

      // 2. Subsequent legitimate claim succeeds and completes cleanly
      await coordinator.handleAlarm();
      expect(env.getState()?.status).toBe("IDLE");
      expect(env.getState()?.terminal_reason).toBe("COMPLETED");
      expect(env.getAlarmMs()).toBeNull();
    } finally {
      perfSpy.mockRestore();
    }
  });
});
