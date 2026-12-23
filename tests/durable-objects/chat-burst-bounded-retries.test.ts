import { describe, expect, it, vi } from "vitest";
import { DEFAULT_TIMING } from "../../src/config/defaults.js";
import {
  ChatBurstCoordinator,
  classifyBurstFailure,
  type BurstAlarmAdapter,
  type BurstSqlAdapter,
  type BurstStateRow
} from "../../src/durable-objects/chat-burst-do.js";
import type { BurstReadyHandler } from "../../src/application/burst-ready-handler.js";
import { AiProviderError } from "../../src/ports/ai-provider.js";
import type { BurstStatus } from "../../src/domain/types.js";
import type {
  AuthoritativeBurstStateResult,
  BurstClaimResult,
  BurstRepository
} from "../../src/ports/repositories.js";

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
        const id = String(bindings[0]);
        const row = seenEvents.get(id);
        return {
          toArray: () =>
            row ? ([{ outbox_event_id: id }] as unknown as T[]) : [],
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

      if (normalized.startsWith("INSERT INTO burst_state")) {
        const isCancel = normalized.includes("VALUES (1, 'IDLE', 'CANCELLED'");
        if (isCancel) {
          const [generation, ownerId, connId, contactId, updatedAtMs] = bindings as [
            number,
            string,
            string,
            string,
            number
          ];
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
            business_connection_id: connId,
            contact_id: contactId,
            updated_at_ms: updatedAtMs
          };
        } else {
          const [
            generation,
            burstStartedAtMs,
            scheduledReplyAtMs,
            maxWaitAtMs,
            isUrgent,
            ownerId,
            connId,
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
            business_connection_id: connId,
            contact_id: contactId,
            updated_at_ms: updatedAtMs
          };
        }
        return { toArray: () => [] as T[], rowsWritten: 1 };
      }

      if (
        normalized.startsWith(
          "UPDATE burst_state SET status = 'PROCESSING', updated_at_ms = ? WHERE id = 1 AND status = 'PENDING_BURST' AND generation = ?"
        )
      ) {
        const [updatedAtMs, generation] = bindings as [number, number];
        if (state && state.status === "PENDING_BURST" && state.generation === generation) {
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
        const [updatedAtMs, generation] = bindings as [number, number];
        if (state && state.status === "PROCESSING" && state.generation === generation) {
          state = { ...state, status: "PENDING_BURST", updated_at_ms: updatedAtMs };
          return { toArray: () => [] as T[], rowsWritten: 1 };
        }
        return { toArray: () => [] as T[], rowsWritten: 0 };
      }

      if (
        normalized.startsWith(
          "UPDATE burst_state SET status = 'IDLE', terminal_reason = 'COMPLETED'"
        )
      ) {
        const [updatedAtMs, generation] = bindings as [number, number];
        if (
          state &&
          state.generation === generation &&
          (state.status === "PROCESSING" || state.status === "PENDING_BURST")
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
        normalized.startsWith(
          "UPDATE burst_state SET status = 'IDLE', terminal_reason = 'FAILED'"
        )
      ) {
        const [updatedAtMs, generation] = bindings as [number, number];
        if (state && state.generation === generation) {
          state = {
            ...state,
            status: "IDLE",
            terminal_reason: "FAILED",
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

      if (normalized.startsWith("UPDATE burst_state SET status = 'IDLE', updated_at_ms = ?")) {
        const [updatedAtMs, generation] = bindings as [number, number];
        if (state && state.generation <= generation) {
          state = { ...state, status: "IDLE", updated_at_ms: updatedAtMs };
          return { toArray: () => [] as T[], rowsWritten: 1 };
        }
        return { toArray: () => [] as T[], rowsWritten: 0 };
      }

      throw new Error(`Unhandled SQL in test: ${normalized}`);
    }
  };

  const alarm: BurstAlarmAdapter = {
    async getAlarm() {
      return alarmMs;
    },
    async setAlarm(ms) {
      alarmMs = ms;
    },
    async deleteAlarm() {
      alarmMs = null;
    }
  };

  return {
    sql,
    alarm,
    getAlarmMs: () => alarmMs,
    nowMs: () => currentNowMs,
    advanceTime: (ms: number) => {
      currentNowMs += ms;
    }
  };
}

interface SimulatedPgBurstRow {
  id: string;
  ownerId: string;
  businessConnectionId: string;
  contactId: string;
  status: BurstStatus;
  generation: number;
  attemptCount: number;
  lastFailureCode: string | null;
  lastFailureReason: string | null;
  lastFailureAt: Date | null;
  failedAt: Date | null;
  processingLeaseUntil: Date | null;
  processingLeaseToken: string | null;
  burstStartedAt: Date | null;
  scheduledReplyAt: Date | null;
  maxWaitAt: Date | null;
  isUrgent: boolean;
  updatedAt: Date;
}

function createTransactionalPgBurstRepo(
  initialRow: Partial<SimulatedPgBurstRow>,
  nowMs: () => number
) {
  const row: SimulatedPgBurstRow = {
    id: "burst-1",
    ownerId: "owner-1",
    businessConnectionId: "conn-1",
    contactId: "contact-1",
    status: "PENDING_BURST",
    generation: 1,
    attemptCount: 0,
    lastFailureCode: null,
    lastFailureReason: null,
    lastFailureAt: null,
    failedAt: null,
    processingLeaseUntil: null,
    processingLeaseToken: null,
    burstStartedAt: new Date(nowMs() - 10_000),
    scheduledReplyAt: new Date(nowMs() - 1_000),
    maxWaitAt: new Date(nowMs() + 30_000),
    isUrgent: false,
    updatedAt: new Date(nowMs()),
    ...initialRow
  };

  // Serialize transactional mutations just like PostgreSQL row locks (FOR UPDATE)
  let txChain = Promise.resolve();
  function withRowLock<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = txChain.then(fn, fn);
    txChain = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  const repo: BurstRepository = {
    async claimForProcessing(input): Promise<BurstClaimResult> {
      return withRowLock(() => {
        const dbNow = new Date(nowMs());
        if (row.generation > input.expectedGeneration) {
          return {
            outcome: "STALE_OR_SUPERSEDED",
            currentGeneration: row.generation,
            status: row.status
          };
        }
        if (
          row.status === "IDLE" ||
          row.status === "CANCELLED_BY_OWNER" ||
          row.status === "FAILED"
        ) {
          return { outcome: "NOT_PENDING", status: row.status };
        }
        const hasActiveLease =
          row.processingLeaseUntil !== null &&
          row.processingLeaseUntil.getTime() > dbNow.getTime();
        if (row.status === "PROCESSING") {
          if (hasActiveLease) {
            return {
              outcome: "ALREADY_PROCESSING",
              generation: row.generation,
              leaseUntil: row.processingLeaseUntil!,
              remainingLeaseMs: Math.max(
                0,
                row.processingLeaseUntil!.getTime() - dbNow.getTime()
              )
            };
          }
          return {
            outcome: "RECOVERY_REQUIRED",
            generation: row.generation,
            leaseUntil: row.processingLeaseUntil
          };
        }
        if (row.attemptCount >= DEFAULT_TIMING.burstMaxAttempts) {
          row.status = "FAILED";
          row.failedAt = row.failedAt ?? dbNow;
          row.lastFailureCode = row.lastFailureCode ?? "MAX_ATTEMPTS_EXHAUSTED";
          row.processingLeaseUntil = null;
          row.processingLeaseToken = null;
          row.updatedAt = dbNow;
          return { outcome: "NOT_PENDING", status: "FAILED" };
        }

        row.status = "PROCESSING";
        row.attemptCount += 1;
        row.processingLeaseToken = input.leaseToken;
        row.processingLeaseUntil = new Date(
          dbNow.getTime() + input.leaseDurationSec * 1000
        );
        row.updatedAt = dbNow;
        return {
          outcome: "CLAIMED",
          burstId: row.id,
          generation: row.generation,
          leaseToken: input.leaseToken,
          leaseUntil: row.processingLeaseUntil,
          burstStartedAt: row.burstStartedAt,
          isUrgent: row.isUrgent
        };
      });
    },

    async getAuthoritativeBurstState(input): Promise<AuthoritativeBurstStateResult> {
      if (row.generation > input.expectedGeneration) {
        return {
          outcome: "SUPERSEDED",
          currentGeneration: row.generation,
          status: row.status
        };
      }
      if (
        row.status === "IDLE" ||
        row.status === "CANCELLED_BY_OWNER" ||
        row.status === "FAILED"
      ) {
        return { outcome: "TERMINAL_OR_MISSING", status: row.status };
      }
      if (row.status === "PENDING_BURST") {
        return { outcome: "PENDING_BURST", generation: row.generation };
      }
      const leaseActive =
        row.processingLeaseUntil !== null &&
        row.processingLeaseUntil.getTime() > nowMs();
      return leaseActive
        ? { outcome: "ACTIVE_PROCESSING_LEASE", generation: row.generation }
        : { outcome: "EXPIRED_PROCESSING_LEASE", generation: row.generation };
    },

    async validateProcessingLease(input) {
      if (
        row.id === input.burstId &&
        row.status === "PROCESSING" &&
        row.generation === input.expectedGeneration &&
        row.processingLeaseToken === input.leaseToken &&
        row.processingLeaseUntil !== null &&
        row.processingLeaseUntil.getTime() > nowMs()
      ) {
        return {
          valid: true,
          remainingLeaseMs: row.processingLeaseUntil.getTime() - nowMs()
        };
      }
      return { valid: false };
    },

    async completeBurstProcessingAtomically(input) {
      return withRowLock(() => {
        if (
          row.id !== input.burstId ||
          row.status !== "PROCESSING" ||
          row.generation !== input.expectedGeneration ||
          row.processingLeaseToken !== input.leaseToken ||
          !row.processingLeaseUntil ||
          row.processingLeaseUntil.getTime() <= nowMs()
        ) {
          return { completed: false, messageCount: 0 };
        }
        row.status = "IDLE";
        row.processingLeaseUntil = null;
        row.processingLeaseToken = null;
        row.updatedAt = new Date(nowMs());
        return {
          completed: true,
          messageCount: Number(input.auditMetadata.messageCount ?? 0)
        };
      });
    },

    async releaseProcessingOnFailure(input) {
      return withRowLock(() => {
        if (
          row.id !== input.burstId ||
          row.status !== "PROCESSING" ||
          row.generation !== input.expectedGeneration ||
          row.processingLeaseToken !== input.leaseToken
        ) {
          return { released: false };
        }
        row.status = "PENDING_BURST";
        row.processingLeaseUntil = null;
        row.processingLeaseToken = null;
        row.updatedAt = new Date(nowMs());
        return { released: true };
      });
    },

    async recordProcessingFailureAtomically(input) {
      return withRowLock(() => {
        const dbNow = new Date(nowMs());
        if (
          row.id !== input.burstId ||
          row.status !== "PROCESSING" ||
          row.generation !== input.expectedGeneration ||
          row.processingLeaseToken !== input.leaseToken
        ) {
          return {
            updated: false,
            terminal:
              row.status === "FAILED" ||
              row.status === "IDLE" ||
              row.status === "CANCELLED_BY_OWNER",
            attemptCount: row.attemptCount
          };
        }
        const terminal = !input.retryable || row.attemptCount >= input.maxAttempts;
        row.status = terminal ? "FAILED" : "PENDING_BURST";
        row.processingLeaseUntil = null;
        row.processingLeaseToken = null;
        row.lastFailureCode = input.failureCode;
        row.lastFailureReason = input.failureReason;
        row.lastFailureAt = dbNow;
        row.failedAt = terminal ? dbNow : null;
        row.updatedAt = dbNow;
        return {
          updated: true,
          terminal,
          attemptCount: row.attemptCount
        };
      });
    },

    async listNonDeletedBurstMessages() {
      return [];
    },
    async listRecentConversationMessages() {
      return [];
    },
    async findOverdueBursts() {
      if (
        row.status === "PENDING_BURST" &&
        row.scheduledReplyAt !== null &&
        row.scheduledReplyAt.getTime() <= nowMs()
      ) {
        return [
          {
            burstId: row.id,
            ownerId: row.ownerId,
            businessConnectionId: row.businessConnectionId,
            contactId: row.contactId,
            status: row.status,
            generation: row.generation,
            burstStartedAt: row.burstStartedAt,
            scheduledReplyAt: row.scheduledReplyAt,
            maxWaitAt: row.maxWaitAt,
            isUrgent: row.isUrgent
          }
        ];
      }
      return [];
    },
    async recoverExpiredProcessingBursts() {
      return withRowLock(() => {
        const dbNow = new Date(nowMs());
        if (
          row.status !== "PROCESSING" ||
          (row.processingLeaseUntil !== null &&
            row.processingLeaseUntil.getTime() > dbNow.getTime())
        ) {
          return [];
        }
        if (row.attemptCount >= DEFAULT_TIMING.burstMaxAttempts) {
          row.status = "FAILED";
          row.processingLeaseUntil = null;
          row.processingLeaseToken = null;
          row.lastFailureCode =
            row.lastFailureCode ?? "EXPIRED_LEASE_MAX_ATTEMPTS";
          row.lastFailureReason =
            row.lastFailureReason ?? "processing_lease_expired_after_max_attempts";
          row.lastFailureAt = row.lastFailureAt ?? dbNow;
          row.failedAt = row.failedAt ?? dbNow;
          row.updatedAt = dbNow;
          return [];
        }
        row.status = "PENDING_BURST";
        row.processingLeaseUntil = null;
        row.processingLeaseToken = null;
        row.updatedAt = dbNow;
        return [
          {
            burstId: row.id,
            ownerId: row.ownerId,
            businessConnectionId: row.businessConnectionId,
            contactId: row.contactId,
            generation: row.generation,
            burstStartedAt: row.burstStartedAt,
            scheduledReplyAt: row.scheduledReplyAt,
            maxWaitAt: row.maxWaitAt,
            isUrgent: row.isUrgent
          }
        ];
      });
    }
  };

  return { repo, row };
}

async function seedPendingBurst(coordinator: ChatBurstCoordinator, nowMs: number) {
  await coordinator.handleEnqueueContactMessage({
    outboxEventId: "outbox-1",
    ownerId: "owner-1",
    businessConnectionId: "conn-1",
    contactId: "contact-1",
    messageId: "msg-1",
    receivedAtMs: nowMs - 10_000,
    generation: 1,
    burstStartedAtMs: nowMs - 10_000,
    scheduledReplyAtMs: nowMs - 1_000,
    maxWaitAtMs: nowMs + 30_000,
    isUrgent: false
  });
}

describe("Phase R2 — Bounded Burst Retries & Terminal Failure Handling", () => {
  it("1. Non-retryable INVALID_OUTPUT transitions burst to terminal FAILED on first failure without rethrowing", async () => {
    const env = createInMemoryBurstDoEnv();
    const { repo, row } = createTransactionalPgBurstRepo({}, env.nowMs);
    const handler: BurstReadyHandler = {
      handle: vi.fn(async () => {
        throw new AiProviderError("INVALID_OUTPUT", false, "Malformed JSON from Gemini");
      })
    };
    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      handler,
      env.nowMs
    );

    await seedPendingBurst(coordinator, env.nowMs());
    await expect(coordinator.handleAlarm()).resolves.toBeUndefined();

    expect(row.status).toBe("FAILED");
    expect(row.attemptCount).toBe(1);
    expect(row.lastFailureCode).toBe("INVALID_OUTPUT");
    expect(row.lastFailureReason).toContain("Malformed JSON");
    expect(row.failedAt).not.toBeNull();
    expect(coordinator.getState()?.status).toBe("IDLE");
    expect(coordinator.getState()?.terminal_reason).toBe("FAILED");
    expect(env.getAlarmMs()).toBeNull();
  });

  it("2. Other permanent AI errors (PERMANENT, retryable=false) become terminal FAILED immediately", async () => {
    const env = createInMemoryBurstDoEnv();
    const { repo, row } = createTransactionalPgBurstRepo({}, env.nowMs);
    const handler: BurstReadyHandler = {
      handle: vi.fn(async () => {
        throw new AiProviderError("PERMANENT", false, "Model rejected request", 400);
      })
    };
    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      handler,
      env.nowMs
    );

    await seedPendingBurst(coordinator, env.nowMs());
    await expect(coordinator.handleAlarm()).resolves.toBeUndefined();

    expect(row.status).toBe("FAILED");
    expect(row.attemptCount).toBe(1);
    expect(row.lastFailureCode).toBe("PERMANENT");
    expect(row.failedAt).not.toBeNull();
  });

  it("3 & 4. Retryable failures retry up to 4 times and transition to terminal FAILED on the 5th attempt", async () => {
    const env = createInMemoryBurstDoEnv();
    const { repo, row } = createTransactionalPgBurstRepo({}, env.nowMs);
    const handler: BurstReadyHandler = {
      handle: vi.fn(async () => {
        throw new AiProviderError("TIMEOUT", true, "Gemini request timed out");
      })
    };
    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      handler,
      env.nowMs
    );

    await seedPendingBurst(coordinator, env.nowMs());

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await expect(coordinator.handleAlarm()).rejects.toThrow("timed out");
      expect(row.status).toBe("PENDING_BURST");
      expect(row.attemptCount).toBe(attempt);
      expect(row.lastFailureCode).toBe("TIMEOUT");
      expect(row.failedAt).toBeNull();
      expect(coordinator.getState()?.status).toBe("PENDING_BURST");
    }

    // 5th attempt exhausts maxAttempts (5) and becomes terminal FAILED without rethrowing
    await expect(coordinator.handleAlarm()).resolves.toBeUndefined();
    expect(row.status).toBe("FAILED");
    expect(row.attemptCount).toBe(5);
    expect(row.lastFailureCode).toBe("TIMEOUT");
    expect(row.failedAt).not.toBeNull();
    expect(coordinator.getState()?.status).toBe("IDLE");
    expect(coordinator.getState()?.terminal_reason).toBe("FAILED");
    expect(env.getAlarmMs()).toBeNull();
  });

  it("5 & 6. Terminal FAILED burst is never selected by Cron recovery and expired lease at maxAttempts cannot revive it", async () => {
    const env = createInMemoryBurstDoEnv();
    const { repo, row } = createTransactionalPgBurstRepo(
      {
        status: "PROCESSING",
        attemptCount: 5,
        processingLeaseToken: "lease-5",
        processingLeaseUntil: new Date(env.nowMs() - 1_000)
      },
      env.nowMs
    );

    const recovered = await repo.recoverExpiredProcessingBursts(50);
    expect(recovered).toHaveLength(0);
    expect(row.status).toBe("FAILED");
    expect(row.lastFailureCode).toBe("EXPIRED_LEASE_MAX_ATTEMPTS");
    expect(await repo.findOverdueBursts(50)).toHaveLength(0);

    // Also verify DO handleRecover refuses to resurrect a FAILED burst
    const handler: BurstReadyHandler = {
      handle: vi.fn(async () => ({ outcome: "COMPLETED" as const, messageCount: 1 }))
    };
    const coordinator = new ChatBurstCoordinator(
      env.sql,
      env.alarm,
      repo,
      handler,
      env.nowMs
    );
    await seedPendingBurst(coordinator, env.nowMs());
    // Simulate DO already marked FAILED locally (with its alarm deleted)
    env.sql.exec(
      `UPDATE burst_state SET status = 'IDLE', terminal_reason = 'FAILED', burst_started_at_ms = NULL, scheduled_reply_at_ms = NULL, max_wait_at_ms = NULL, is_urgent = 0, updated_at_ms = ? WHERE id = 1 AND generation = ?`,
      env.nowMs(),
      1
    );
    await env.alarm.deleteAlarm();
    await coordinator.handleRecover({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      burstStartedAtMs: env.nowMs() - 10_000,
      scheduledReplyAtMs: env.nowMs() - 1_000,
      maxWaitAtMs: env.nowMs() + 30_000,
      isUrgent: false
    });
    expect(coordinator.getState()?.status).toBe("IDLE");
    expect(coordinator.getState()?.terminal_reason).toBe("FAILED");
    expect(env.getAlarmMs()).toBeNull();
  });

  it("7. Stale execution with old leaseToken cannot overwrite a newer terminal failure or complete", async () => {
    const env = createInMemoryBurstDoEnv();
    const { repo, row } = createTransactionalPgBurstRepo(
      {
        status: "FAILED",
        attemptCount: 2,
        lastFailureCode: "INVALID_OUTPUT",
        failedAt: new Date(env.nowMs())
      },
      env.nowMs
    );

    const staleFailure = await repo.recordProcessingFailureAtomically!({
      burstId: row.id,
      expectedGeneration: 1,
      leaseToken: "stale-lease-token",
      retryable: true,
      failureCode: "TIMEOUT",
      failureReason: "stale timeout",
      maxAttempts: 5
    });
    expect(staleFailure.updated).toBe(false);
    expect(row.status).toBe("FAILED");
    expect(row.lastFailureCode).toBe("INVALID_OUTPUT");

    const staleComplete = await repo.completeBurstProcessingAtomically({
      burstId: row.id,
      ownerId: row.ownerId,
      businessConnectionId: row.businessConnectionId,
      contactId: row.contactId,
      expectedGeneration: 1,
      leaseToken: "stale-lease-token",
      auditMetadata: { messageCount: 1 }
    });
    expect(staleComplete.completed).toBe(false);
    expect(row.status).toBe("FAILED");
  });

  it("8 & 9. Concurrent claims cannot exceed 5 attempts and single attempt is never incremented twice", async () => {
    const env = createInMemoryBurstDoEnv();
    const { repo, row } = createTransactionalPgBurstRepo({}, env.nowMs);

    // Concurrent claims for attempt 1: exactly one wins
    const claims = await Promise.all([
      repo.claimForProcessing({
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        expectedGeneration: 1,
        leaseToken: "lease-a",
        leaseDurationSec: 60
      }),
      repo.claimForProcessing({
        ownerId: "owner-1",
        businessConnectionId: "conn-1",
        contactId: "contact-1",
        expectedGeneration: 1,
        leaseToken: "lease-b",
        leaseDurationSec: 60
      })
    ]);
    const claimedList = claims.filter((c) => c.outcome === "CLAIMED");
    expect(claimedList).toHaveLength(1);
    expect(row.attemptCount).toBe(1);

    // Recording failure for that lease does NOT increment attemptCount again
    const winner = claimedList[0]!;
    if (winner.outcome !== "CLAIMED") throw new Error("expected CLAIMED");
    const failRes = await repo.recordProcessingFailureAtomically!({
      burstId: winner.burstId,
      expectedGeneration: 1,
      leaseToken: winner.leaseToken,
      retryable: true,
      failureCode: "TIMEOUT",
      failureReason: "timeout",
      maxAttempts: 5
    });
    expect(failRes).toEqual({ updated: true, terminal: false, attemptCount: 1 });
    expect(row.attemptCount).toBe(1);

    // Attempting to claim when attemptCount is already 5 transitions directly to FAILED
    row.attemptCount = 5;
    row.status = "PENDING_BURST";
    const sixth = await repo.claimForProcessing({
      ownerId: "owner-1",
      businessConnectionId: "conn-1",
      contactId: "contact-1",
      expectedGeneration: 1,
      leaseToken: "lease-6",
      leaseDurationSec: 60
    });
    expect(sixth).toEqual({ outcome: "NOT_PENDING", status: "FAILED" });
    expect(row.attemptCount).toBe(5);
    expect(row.status).toBe("FAILED");
  });

  it("10. Successful burst processing after prior retryable failure completes normally", async () => {
    const env = createInMemoryBurstDoEnv();
    const { repo, row } = createTransactionalPgBurstRepo({}, env.nowMs);
    let callCount = 0;
    const handler: BurstReadyHandler = {
      handle: vi.fn(async (ctx) => {
        callCount += 1;
        if (callCount === 1) {
          throw new AiProviderError("RATE_LIMIT", true, "429 rate limited", 429);
        }
        await repo.completeBurstProcessingAtomically({
          burstId: ctx.burstId,
          ownerId: ctx.ownerId,
          businessConnectionId: ctx.businessConnectionId,
          contactId: ctx.contactId,
          expectedGeneration: ctx.expectedGeneration,
          leaseToken: ctx.leaseToken,
          auditMetadata: { messageCount: 1 }
        });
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

    await seedPendingBurst(coordinator, env.nowMs());
    await expect(coordinator.handleAlarm()).rejects.toThrow("429");
    expect(row.attemptCount).toBe(1);
    expect(row.status).toBe("PENDING_BURST");

    await expect(coordinator.handleAlarm()).resolves.toBeUndefined();
    expect(row.attemptCount).toBe(2);
    expect(row.status).toBe("IDLE");
    expect(coordinator.getState()?.status).toBe("IDLE");
    expect(coordinator.getState()?.terminal_reason).toBe("COMPLETED");
  });

  it("classifyBurstFailure sanitizes URLs, DB strings, and bot tokens from failure reasons", () => {
    const classified = classifyBurstFailure(
      new AiProviderError(
        "INVALID_OUTPUT",
        false,
        "Bad output calling https://api.telegram.org/bot123:secret_tok/sendMessage with postgres://u:p@host/db"
      )
    );
    expect(classified.retryable).toBe(false);
    expect(classified.code).toBe("INVALID_OUTPUT");
    expect(classified.reason).not.toContain("secret_tok");
    expect(classified.reason).not.toContain("postgres://");
  });
});
