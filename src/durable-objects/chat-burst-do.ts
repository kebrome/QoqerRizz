import { createAiProvider } from "../adapters/ai-provider-factory.js";
import { DurableObjectBurstScheduler } from "../adapters/do-burst-scheduler.js";
import { TelegramFetchGateway } from "../adapters/telegram-fetch-gateway.js";
import {
  AiReplyBurstReadyHandler,
  type BurstReadyHandler
} from "../application/burst-ready-handler.js";
import { DraftSendService } from "../application/draft-send-service.js";
import { NotificationDispatcher } from "../application/notification-dispatcher.js";
import { OutboxDispatcher } from "../application/outbox-dispatcher.js";
import { DEFAULT_TIMING } from "../config/defaults.js";
import { parseWorkerEnv } from "../config/env.js";
import { AiProviderError } from "../ports/ai-provider.js";
import { DrizzleConversationBriefRepository } from "../db/repositories/brief-repo.js";
import { DrizzleBurstRepository } from "../db/repositories/burst-repo.js";
import { DrizzleAiRateLimitRepository } from "../db/repositories/rate-limit-repo.js";
import { DrizzleDraftGenerationRepository } from "../db/repositories/draft-generation-repo.js";
import { DrizzleDraftSendRepository } from "../db/repositories/draft-send-repo.js";
import { DrizzleLearningSignalRepository } from "../db/repositories/learning-signal-repo.js";
import { DrizzleNotificationRepository } from "../db/repositories/notification-repo.js";
import { DrizzleOutboxRepository } from "../db/repositories/outbox-repo.js";
import { DrizzlePersonalityRepository } from "../db/repositories/personality-repo.js";
import type {
  BurstCancelEvent,
  BurstDispatchEvent,
  BurstDispatchResult,
  BurstRecoveryEvent
} from "../ports/burst-scheduler.js";
import type { BurstRepository } from "../ports/repositories.js";

export interface BurstStateRow {
  id: number;
  status: string;
  terminal_reason: string | null;
  generation: number;
  burst_started_at_ms: number | null;
  scheduled_reply_at_ms: number | null;
  max_wait_at_ms: number | null;
  is_urgent: number;
  owner_id: string | null;
  business_connection_id: string | null;
  contact_id: string | null;
  updated_at_ms: number;
}

export interface BurstSqlResult<T extends Record<string, unknown>> {
  toArray(): T[];
  rowsWritten?: number;
}

export interface BurstSqlAdapter {
  exec<T extends Record<string, unknown> = Record<string, unknown>>(
    query: string,
    ...bindings: unknown[]
  ): BurstSqlResult<T>;
  transaction<T>(fn: () => T): T;
}

export interface BurstAlarmAdapter {
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTimeMs: number): Promise<void>;
  deleteAlarm(): Promise<void>;
}

const PROCESSING_LEASE_DURATION_SEC = 60;
const RETRYABLE_CONFLICT_BACKOFF_MS = 5_000;

export class ChatBurstCoordinator {
  private schemaInitialized = false;
  private activeProcessingGeneration: number | null = null;

  constructor(
    private readonly sql: BurstSqlAdapter,
    private readonly alarm: BurstAlarmAdapter,
    private readonly burstRepo: BurstRepository,
    private readonly burstReadyHandler: BurstReadyHandler,
    private readonly nowMs: () => number = () => Date.now(),
    private readonly notificationDispatcher?: NotificationDispatcher
  ) {}

  ensureSchema(): void {
    if (this.schemaInitialized) {
      return;
    }

    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS burst_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        status TEXT NOT NULL,
        terminal_reason TEXT,
        generation INTEGER NOT NULL,
        burst_started_at_ms INTEGER,
        scheduled_reply_at_ms INTEGER,
        max_wait_at_ms INTEGER,
        is_urgent INTEGER NOT NULL DEFAULT 0,
        owner_id TEXT,
        business_connection_id TEXT,
        contact_id TEXT,
        updated_at_ms INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS seen_events (
        outbox_event_id TEXT PRIMARY KEY,
        generation INTEGER NOT NULL,
        received_at_ms INTEGER NOT NULL
      );
    `);

    this.schemaInitialized = true;
  }

  getState(): BurstStateRow | null {
    this.ensureSchema();
    const rows = this.sql
      .exec<BurstStateRow & Record<string, unknown>>("SELECT * FROM burst_state WHERE id = 1")
      .toArray();
    return rows[0] ?? null;
  }

  async handleEnqueueContactMessage(
    event: BurstDispatchEvent
  ): Promise<BurstDispatchResult> {
    const enqueueStart = performance.now();
    this.ensureSchema();

    const txOutcome = this.sql.transaction<{
      action: "SET_ALARM" | "DEDUP_REPAIR_ALARM" | "NOOP";
      alarmAtMs: number | null;
    }>(() => {
      const current = this.getState();
      const seenRows = this.sql
        .exec<{ outbox_event_id: string }>(
          "SELECT outbox_event_id FROM seen_events WHERE outbox_event_id = ?",
          event.outboxEventId
        )
        .toArray();

      if (seenRows.length > 0) {
        // Duplicate event: never regress PROCESSING -> PENDING_BURST or resurrect IDLE
        if (
          current &&
          current.status === "PENDING_BURST" &&
          current.generation >= event.generation &&
          current.scheduled_reply_at_ms !== null
        ) {
          return {
            action: "DEDUP_REPAIR_ALARM",
            alarmAtMs: current.scheduled_reply_at_ms
          };
        }
        return { action: "NOOP", alarmAtMs: null };
      }

      if (current && current.generation > event.generation) {
        this.recordSeenEvent(event.outboxEventId, event.generation);
        return { action: "NOOP", alarmAtMs: null };
      }

      // Same-generation enqueue when already PROCESSING or terminal IDLE must not regress
      if (
        current &&
        current.generation === event.generation &&
        (current.status === "PROCESSING" ||
          (current.status === "IDLE" && current.terminal_reason !== null))
      ) {
        this.recordSeenEvent(event.outboxEventId, event.generation);
        return { action: "NOOP", alarmAtMs: null };
      }

      const now = this.nowMs();
      this.sql.exec(
        `INSERT INTO burst_state (
          id, status, terminal_reason, generation, burst_started_at_ms, scheduled_reply_at_ms,
          max_wait_at_ms, is_urgent, owner_id, business_connection_id, contact_id, updated_at_ms
        ) VALUES (1, 'PENDING_BURST', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = 'PENDING_BURST',
          terminal_reason = NULL,
          generation = excluded.generation,
          burst_started_at_ms = excluded.burst_started_at_ms,
          scheduled_reply_at_ms = excluded.scheduled_reply_at_ms,
          max_wait_at_ms = excluded.max_wait_at_ms,
          is_urgent = excluded.is_urgent,
          owner_id = excluded.owner_id,
          business_connection_id = excluded.business_connection_id,
          contact_id = excluded.contact_id,
          updated_at_ms = excluded.updated_at_ms`,
        event.generation,
        event.burstStartedAtMs,
        event.scheduledReplyAtMs,
        event.maxWaitAtMs,
        event.isUrgent ? 1 : 0,
        event.ownerId,
        event.businessConnectionId,
        event.contactId,
        now
      );

      this.recordSeenEvent(event.outboxEventId, event.generation);
      return { action: "SET_ALARM", alarmAtMs: event.scheduledReplyAtMs };
    });

    if (txOutcome.action === "SET_ALARM" && txOutcome.alarmAtMs !== null) {
      await this.alarm.setAlarm(txOutcome.alarmAtMs);
      console.info(
        JSON.stringify({
          stage: "burst_enqueue_timing",
          action: txOutcome.action,
          generation: event.generation,
          isUrgent: event.isUrgent,
          totalMs: Math.round(performance.now() - enqueueStart)
        })
      );
      return { outcome: "ACCEPTED", deduplicated: false };
    }

    if (txOutcome.action === "DEDUP_REPAIR_ALARM" && txOutcome.alarmAtMs !== null) {
      const existingAlarm = await this.alarm.getAlarm();
      if (existingAlarm === null) {
        await this.alarm.setAlarm(txOutcome.alarmAtMs);
      }
      console.info(
        JSON.stringify({
          stage: "burst_enqueue_timing",
          action: txOutcome.action,
          generation: event.generation,
          isUrgent: event.isUrgent,
          totalMs: Math.round(performance.now() - enqueueStart)
        })
      );
      return { outcome: "ACCEPTED", deduplicated: true };
    }

    console.info(
      JSON.stringify({
        stage: "burst_enqueue_timing",
        action: txOutcome.action,
        generation: event.generation,
        isUrgent: event.isUrgent,
        totalMs: Math.round(performance.now() - enqueueStart)
      })
    );
    return { outcome: "ACCEPTED", deduplicated: true };
  }

  async handleCancel(event: BurstCancelEvent): Promise<BurstDispatchResult> {
    this.ensureSchema();

    const shouldDeleteAlarm = this.sql.transaction<boolean>(() => {
      const current = this.getState();

      if (current && current.generation > event.generation) {
        this.recordSeenEvent(event.outboxEventId, event.generation);
        return false;
      }

      const now = this.nowMs();
      this.sql.exec(
        `INSERT INTO burst_state (
          id, status, terminal_reason, generation, burst_started_at_ms, scheduled_reply_at_ms,
          max_wait_at_ms, is_urgent, owner_id, business_connection_id, contact_id, updated_at_ms
        ) VALUES (1, 'IDLE', 'CANCELLED', ?, NULL, NULL, NULL, 0, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = 'IDLE',
          terminal_reason = 'CANCELLED',
          generation = excluded.generation,
          burst_started_at_ms = NULL,
          scheduled_reply_at_ms = NULL,
          max_wait_at_ms = NULL,
          is_urgent = 0,
          owner_id = excluded.owner_id,
          business_connection_id = excluded.business_connection_id,
          contact_id = excluded.contact_id,
          updated_at_ms = excluded.updated_at_ms`,
        event.generation,
        event.ownerId,
        event.businessConnectionId,
        event.contactId,
        now
      );

      this.recordSeenEvent(event.outboxEventId, event.generation);
      return true;
    });

    if (!shouldDeleteAlarm) {
      return { outcome: "ACCEPTED", deduplicated: true };
    }

    await this.alarm.deleteAlarm();
    return { outcome: "ACCEPTED", deduplicated: false };
  }

  async handleRecover(event: BurstRecoveryEvent): Promise<BurstDispatchResult> {
    this.ensureSchema();

    const initial = this.getState();
    if (
      initial &&
      initial.generation === event.expectedGeneration &&
      initial.status === "PROCESSING" &&
      this.activeProcessingGeneration === event.expectedGeneration
    ) {
      // Authoritative PostgreSQL revalidation (single-clock PG now(), never Worker wall clock).
      // Database errors propagate so Cron retries rather than guessing.
      const pgState = await this.burstRepo.getAuthoritativeBurstState({
        ownerId: event.ownerId,
        businessConnectionId: event.businessConnectionId,
        contactId: event.contactId,
        expectedGeneration: event.expectedGeneration
      });

      switch (pgState.outcome) {
        case "ACTIVE_PROCESSING_LEASE":
        case "EXPIRED_PROCESSING_LEASE":
          return { outcome: "ACCEPTED", deduplicated: true };

        case "SUPERSEDED":
          this.sql.exec(
            `UPDATE burst_state
             SET status = 'IDLE', updated_at_ms = ?
             WHERE id = 1 AND generation <= ?`,
            this.nowMs(),
            event.expectedGeneration
          );
          return { outcome: "ACCEPTED", deduplicated: true };

        case "TERMINAL_OR_MISSING": {
          const termRes = this.sql.exec(
            `UPDATE burst_state
             SET status = 'IDLE',
                 terminal_reason = 'COMPLETED',
                 burst_started_at_ms = NULL,
                 scheduled_reply_at_ms = NULL,
                 max_wait_at_ms = NULL,
                 is_urgent = 0,
                 updated_at_ms = ?
             WHERE id = 1 AND generation = ?`,
            this.nowMs(),
            event.expectedGeneration
          );
          const updated =
            termRes.rowsWritten ??
            (this.getState()?.generation === event.expectedGeneration &&
            this.getState()?.status === "IDLE"
              ? 1
              : 0);
          if (updated > 0) {
            await this.alarm.deleteAlarm();
          }
          return { outcome: "ACCEPTED", deduplicated: true };
        }

        case "PENDING_BURST":
          // PostgreSQL has already recovered the lease to PENDING_BURST; proceed to restore local state & alarm.
          break;
      }
    }

    const txOutcome = this.sql.transaction<{
      action: "RECONCILE" | "IGNORED";
      alarmAtMs: number | null;
      wasAlreadyPendingSameGen: boolean;
    }>(() => {
      const current = this.getState();
      const now = this.nowMs();

      if (current && current.generation > event.expectedGeneration) {
        return {
          action: "IGNORED",
          alarmAtMs: null,
          wasAlreadyPendingSameGen: false
        };
      }

      if (
        current &&
        current.generation === event.expectedGeneration &&
        current.status === "IDLE" &&
        (current.terminal_reason === "COMPLETED" ||
          current.terminal_reason === "CANCELLED" ||
          current.terminal_reason === "FAILED")
      ) {
        // Never resurrect already completed, cancelled, or terminally failed bursts
        return {
          action: "IGNORED",
          alarmAtMs: null,
          wasAlreadyPendingSameGen: false
        };
      }

      const rawTargetReplyAt =
        event.scheduledReplyAtMs ?? current?.scheduled_reply_at_ms ?? now;
      const targetReplyAt =
        event.maxWaitAtMs != null
          ? Math.min(rawTargetReplyAt, event.maxWaitAtMs)
          : rawTargetReplyAt;

      const wasAlreadyPendingSameGen = Boolean(
        current &&
          current.generation === event.expectedGeneration &&
          current.status === "PENDING_BURST"
      );

      // Update/restore local scheduling fields from the authoritative PostgreSQL payload
      this.sql.exec(
        `INSERT INTO burst_state (
          id, status, terminal_reason, generation, burst_started_at_ms, scheduled_reply_at_ms,
          max_wait_at_ms, is_urgent, owner_id, business_connection_id, contact_id, updated_at_ms
        ) VALUES (1, 'PENDING_BURST', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          status = 'PENDING_BURST',
          terminal_reason = NULL,
          generation = excluded.generation,
          burst_started_at_ms = excluded.burst_started_at_ms,
          scheduled_reply_at_ms = excluded.scheduled_reply_at_ms,
          max_wait_at_ms = excluded.max_wait_at_ms,
          is_urgent = excluded.is_urgent,
          owner_id = excluded.owner_id,
          business_connection_id = excluded.business_connection_id,
          contact_id = excluded.contact_id,
          updated_at_ms = excluded.updated_at_ms`,
        event.expectedGeneration,
        event.burstStartedAtMs,
        targetReplyAt,
        event.maxWaitAtMs,
        event.isUrgent ? 1 : 0,
        event.ownerId,
        event.businessConnectionId,
        event.contactId,
        now
      );

      return {
        action: "RECONCILE",
        alarmAtMs: targetReplyAt,
        wasAlreadyPendingSameGen
      };
    });

    if (txOutcome.action === "IGNORED" || txOutcome.alarmAtMs === null) {
      return { outcome: "ACCEPTED", deduplicated: true };
    }

    const existingAlarm = await this.alarm.getAlarm();
    const alarmChanged = existingAlarm !== txOutcome.alarmAtMs;
    if (alarmChanged) {
      const beforeSet = this.getState();
      if (
        !beforeSet ||
        beforeSet.generation !== event.expectedGeneration ||
        beforeSet.status !== "PENDING_BURST"
      ) {
        return { outcome: "ACCEPTED", deduplicated: true };
      }

      await this.alarm.setAlarm(txOutcome.alarmAtMs);

      // Reconcile if a newer generation or cancellation committed while setAlarm was awaiting
      const afterSet = this.getState();
      if (!afterSet || afterSet.status === "IDLE") {
        await this.alarm.deleteAlarm();
        return { outcome: "ACCEPTED", deduplicated: true };
      }
      if (
        afterSet.generation > event.expectedGeneration &&
        afterSet.status === "PENDING_BURST" &&
        afterSet.scheduled_reply_at_ms !== null
      ) {
        await this.alarm.setAlarm(afterSet.scheduled_reply_at_ms);
        return { outcome: "ACCEPTED", deduplicated: true };
      }
    }

    return {
      outcome: "ACCEPTED",
      deduplicated: txOutcome.wasAlreadyPendingSameGen && !alarmChanged
    };
  }

  async handleAlarm(): Promise<void> {
    this.ensureSchema();
    const state = this.getState();
    if (
      !state ||
      state.status !== "PENDING_BURST" ||
      !state.owner_id ||
      !state.business_connection_id ||
      !state.contact_id
    ) {
      return;
    }

    const expectedGeneration = state.generation;
    const preClaimUpdatedAtMs = state.updated_at_ms;
    const burstStartedAtMs = state.burst_started_at_ms;
    const scheduledReplyAtMs = state.scheduled_reply_at_ms;
    const ownerId = state.owner_id;
    const businessConnectionId = state.business_connection_id;
    const contactId = state.contact_id;
    const alarmFiredNowMs = this.nowMs();
    const claimStartedMonoMs = performance.now();

    const claim = await this.burstRepo.claimForProcessing({
      ownerId,
      businessConnectionId,
      contactId,
      expectedGeneration,
      leaseToken: crypto.randomUUID(),
      leaseDurationSec: PROCESSING_LEASE_DURATION_SEC
    });
    const claimMs = Math.round(performance.now() - claimStartedMonoMs);

    switch (claim.outcome) {
      case "CLAIMED": {
        const res = this.sql.exec(
          `UPDATE burst_state
           SET status = 'PROCESSING', updated_at_ms = ?
           WHERE id = 1 AND status = 'PENDING_BURST' AND generation = ?`,
          this.nowMs(),
          expectedGeneration
        );

        const rowsUpdated =
          res.rowsWritten ?? (this.getState()?.status === "PROCESSING" ? 1 : 0);
        if (rowsUpdated === 0) {
          // Local generation advanced concurrently; release the PG processing lease safely
          await this.burstRepo
            .releaseProcessingOnFailure({
              burstId: claim.burstId,
              expectedGeneration: claim.generation,
              leaseToken: claim.leaseToken
            })
            .catch(() => {});
          return;
        }

        let handlerResult;
        this.activeProcessingGeneration = expectedGeneration;
        const handlerStartMonoMs = performance.now();
        try {
          handlerResult = await this.burstReadyHandler.handle({
            burstId: claim.burstId,
            ownerId,
            businessConnectionId,
            contactId,
            expectedGeneration: claim.generation,
            leaseToken: claim.leaseToken,
            burstStartedAtMs: claim.burstStartedAt?.getTime() ?? null,
            isUrgent: claim.isUrgent
          });
        } catch (error) {
          const failure = classifyBurstFailure(error);
          console.error(
            JSON.stringify({
              stage: "chat_burst_alarm_handler",
              burstId: claim.burstId,
              generation: claim.generation,
              failureCode: failure.code,
              retryable: failure.retryable
            })
          );

          if (this.burstRepo.recordProcessingFailureAtomically) {
            const failureOutcome =
              await this.burstRepo.recordProcessingFailureAtomically({
                burstId: claim.burstId,
                expectedGeneration: claim.generation,
                leaseToken: claim.leaseToken,
                retryable: failure.retryable,
                failureCode: failure.code,
                failureReason: failure.reason,
                maxAttempts: DEFAULT_TIMING.burstMaxAttempts
              });

            if (!failureOutcome.updated) {
              return;
            }

            if (failureOutcome.terminal) {
              this.sql.exec(
                `UPDATE burst_state
                 SET status = 'IDLE',
                     terminal_reason = 'FAILED',
                     burst_started_at_ms = NULL,
                     scheduled_reply_at_ms = NULL,
                     max_wait_at_ms = NULL,
                     is_urgent = 0,
                     updated_at_ms = ?
                 WHERE id = 1 AND generation = ?`,
                this.nowMs(),
                expectedGeneration
              );
              await this.alarm.deleteAlarm();
              return;
            }

            this.sql.exec(
              `UPDATE burst_state
               SET status = 'PENDING_BURST', updated_at_ms = ?
               WHERE id = 1 AND status = 'PROCESSING' AND generation = ?`,
              this.nowMs(),
              expectedGeneration
            );
            throw error;
          }

          await this.burstRepo
            .releaseProcessingOnFailure({
              burstId: claim.burstId,
              expectedGeneration: claim.generation,
              leaseToken: claim.leaseToken
            })
            .catch(() => {});

          this.sql.exec(
            `UPDATE burst_state
             SET status = 'PENDING_BURST', updated_at_ms = ?
             WHERE id = 1 AND status = 'PROCESSING' AND generation = ?`,
            this.nowMs(),
            expectedGeneration
          );
          throw error;
        } finally {
          if (this.activeProcessingGeneration === expectedGeneration) {
            this.activeProcessingGeneration = null;
          }
        }

        if (handlerResult.outcome === "COMPLETED") {
          const completedRes = this.sql.exec(
            `UPDATE burst_state
             SET status = 'IDLE',
                 terminal_reason = 'COMPLETED',
                 burst_started_at_ms = NULL,
                 scheduled_reply_at_ms = NULL,
                 max_wait_at_ms = NULL,
                 is_urgent = 0,
                 updated_at_ms = ?
             WHERE id = 1 AND generation = ? AND status IN ('PROCESSING', 'PENDING_BURST')`,
            this.nowMs(),
            expectedGeneration
          );
          const completedRows =
            completedRes.rowsWritten ??
            (this.getState()?.generation === expectedGeneration &&
            this.getState()?.status === "IDLE"
              ? 1
              : 0);
          if (completedRows > 0) {
            await this.alarm.deleteAlarm();
          }
          const handlerMs = Math.round(performance.now() - handlerStartMonoMs);
          let notifyMs: number | null = null;
          if (handlerResult.notificationId && this.notificationDispatcher) {
            const notifyStart = performance.now();
            await this.notificationDispatcher
              .dispatchNotification(handlerResult.notificationId)
              .catch(() => {});
            notifyMs = Math.round(performance.now() - notifyStart);
          }
          const alarmProcessingMs = Math.round(
            performance.now() - claimStartedMonoMs
          );
          const actualBurstWaitMs =
            burstStartedAtMs !== null
              ? Math.max(0, alarmFiredNowMs - burstStartedAtMs)
              : null;
          const plannedBurstWaitMs =
            burstStartedAtMs !== null && scheduledReplyAtMs !== null
              ? Math.max(0, scheduledReplyAtMs - burstStartedAtMs)
              : null;
          const alarmScheduleDelayMs =
            scheduledReplyAtMs !== null
              ? Math.max(0, alarmFiredNowMs - scheduledReplyAtMs)
              : null;
          console.info(
            JSON.stringify({
              stage: "chat_burst_alarm_timing",
              generation: expectedGeneration,
              outcome: handlerResult.outcome,
              plannedBurstWaitMs,
              alarmScheduleDelayMs,
              burstWaitMs: actualBurstWaitMs,
              claimMs,
              handlerMs,
              notifyMs,
              alarmProcessingMs,
              totalFromBurstStartMs:
                actualBurstWaitMs !== null
                  ? actualBurstWaitMs + alarmProcessingMs
                  : null
            })
          );
        } else {
          this.sql.exec(
            `UPDATE burst_state
             SET status = 'IDLE',
                 terminal_reason = NULL,
                 burst_started_at_ms = NULL,
                 scheduled_reply_at_ms = NULL,
                 max_wait_at_ms = NULL,
                 is_urgent = 0,
                 updated_at_ms = ?
             WHERE id = 1 AND status = 'PROCESSING' AND generation = ?`,
            this.nowMs(),
            expectedGeneration
          );
        }
        return;
      }

      case "ALREADY_PROCESSING": {
        // Use PostgreSQL-computed remainingLeaseMs and monotonic elapsed time + preClaimUpdatedAtMs
        // fencing (zero cross-clock wall-time comparison) so a stale response cannot undo Cron recovery.
        const elapsedMs = performance.now() - claimStartedMonoMs;
        const shouldConverge = this.sql.transaction<boolean>(() => {
          if (claim.remainingLeaseMs <= 0 || elapsedMs >= claim.remainingLeaseMs) {
            return false;
          }
          const current = this.getState();
          if (
            !current ||
            current.generation !== expectedGeneration ||
            current.status !== "PENDING_BURST" ||
            current.updated_at_ms !== preClaimUpdatedAtMs
          ) {
            return false;
          }
          this.sql.exec(
            `UPDATE burst_state
             SET status = 'PROCESSING', updated_at_ms = ?
             WHERE id = 1 AND status = 'PENDING_BURST' AND generation = ?`,
            this.nowMs(),
            expectedGeneration
          );
          return true;
        });

        if (shouldConverge) {
          const latest = this.getState();
          if (
            latest &&
            latest.generation === expectedGeneration &&
            latest.status === "PROCESSING"
          ) {
            await this.alarm.deleteAlarm();
          }
        }
        return;
      }

      case "RECOVERY_REQUIRED":
        // Do NOT clear local state or delete alarms; Cron recovery owns expired-lease recovery
        return;

      case "STALE_OR_SUPERSEDED":
        this.sql.exec(
          `UPDATE burst_state
           SET status = 'IDLE', updated_at_ms = ?
           WHERE id = 1 AND generation <= ?`,
          this.nowMs(),
          expectedGeneration
        );
        return;

      case "INELIGIBLE":
      case "NOT_PENDING":
        this.sql.exec(
          `UPDATE burst_state
           SET status = 'IDLE',
               terminal_reason = 'CANCELLED',
               burst_started_at_ms = NULL,
               scheduled_reply_at_ms = NULL,
               max_wait_at_ms = NULL,
               is_urgent = 0,
               updated_at_ms = ?
           WHERE id = 1 AND generation <= ?`,
          this.nowMs(),
          expectedGeneration
        );
        await this.alarm.deleteAlarm();
        return;

      case "RETRYABLE_CONFLICT":
        await this.alarm.setAlarm(this.nowMs() + RETRYABLE_CONFLICT_BACKOFF_MS);
        return;

      case "INTERNAL_STATE_ERROR":
        console.error("ChatBurstDO internal state error", {
          ownerId,
          businessConnectionId,
          contactId,
          expectedGeneration,
          reason: claim.reason
        });
        return;
    }
  }

  private recordSeenEvent(outboxEventId: string, generation: number): void {
    this.sql.exec(
      `INSERT OR IGNORE INTO seen_events (outbox_event_id, generation, received_at_ms)
       VALUES (?, ?, ?)`,
      outboxEventId,
      generation,
      this.nowMs()
    );
  }
}

function sanitizeFailureReason(raw: string): string {
  const cleaned = raw
    .replace(/postgres(?:ql)?:\/\/\S+/gi, "[DB_URL]")
    .replace(/https?:\/\/\S+/gi, "[URL]")
    .replace(/bot\d+:[A-Za-z0-9_-]+/g, "bot[REDACTED]")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return "unknown_failure";
  }
  return cleaned.length > 200 ? `${cleaned.slice(0, 197)}...` : cleaned;
}

export function classifyBurstFailure(error: unknown): {
  retryable: boolean;
  code: string;
  reason: string;
} {
  if (error instanceof AiProviderError) {
    return {
      retryable: error.retryable,
      code: error.kind,
      reason: sanitizeFailureReason(error.message)
    };
  }

  if (typeof error === "object" && error !== null) {
    const record = error as {
      name?: unknown;
      kind?: unknown;
      retryable?: unknown;
      message?: unknown;
    };
    const msg =
      typeof record.message === "string" ? record.message : "unknown_error";
    if (record.retryable === false) {
      const code =
        typeof record.kind === "string"
          ? record.kind
          : typeof record.name === "string"
            ? record.name
            : "PERMANENT_ERROR";
      return {
        retryable: false,
        code,
        reason: sanitizeFailureReason(msg)
      };
    }
    if (record.name === "InferenceBudgetExhaustedError") {
      return {
        retryable: true,
        code: "INFERENCE_BUDGET_EXHAUSTED",
        reason: sanitizeFailureReason(msg)
      };
    }
    const code =
      typeof record.kind === "string"
        ? record.kind
        : typeof record.name === "string" && record.name.length > 0
          ? record.name
          : "UNEXPECTED_ERROR";
    return {
      retryable: true,
      code,
      reason: sanitizeFailureReason(msg)
    };
  }

  return {
    retryable: true,
    code: "UNEXPECTED_ERROR",
    reason: sanitizeFailureReason(String(error))
  };
}

export class ChatBurstDO {
  private readonly coordinator: ChatBurstCoordinator;
  private readonly burstReadyHandler: BurstReadyHandler;

  constructor(
    private readonly state: DurableObjectState,
    envBindings: Record<string, unknown>
  ) {
    const env = parseWorkerEnv(envBindings);
    const burstRepo = new DrizzleBurstRepository(env.DATABASE_URL);
    const briefRepo = new DrizzleConversationBriefRepository(env.DATABASE_URL);
    const rateLimitRepo = new DrizzleAiRateLimitRepository(env.DATABASE_URL);
    const personalityRepo = new DrizzlePersonalityRepository(env.DATABASE_URL);
    const learningSignalRepo = new DrizzleLearningSignalRepository(env.DATABASE_URL);
    const draftGenerationRepo = new DrizzleDraftGenerationRepository(
      env.DATABASE_URL,
      learningSignalRepo
    );
    const aiProvider = createAiProvider(env);
    const outboxQueue = envBindings.OUTBOX_RETRY_QUEUE as
      | { send: (msg: { outboxEventId: string }) => Promise<void> }
      | undefined;
    const notificationRepo = new DrizzleNotificationRepository(env.DATABASE_URL);
    const telegramGateway = new TelegramFetchGateway(
      env.CONFIG_BOT_TOKEN,
      env.BUSINESS_BOT_TOKEN
    );
    const notificationDispatcher = new NotificationDispatcher(
      notificationRepo,
      telegramGateway
    );
    const outboxRepo = new DrizzleOutboxRepository(env.DATABASE_URL);
    const draftSendRepo = new DrizzleDraftSendRepository(env.DATABASE_URL);
    const draftSendService = new DraftSendService(
      draftSendRepo,
      telegramGateway,
      notificationDispatcher
    );
    const outboxDispatcher = new OutboxDispatcher(
      outboxRepo,
      new DurableObjectBurstScheduler(
        envBindings.CHAT_BURST_DO as DurableObjectNamespace
      ),
      outboxQueue,
      undefined,
      notificationDispatcher,
      undefined,
      draftSendService,
      env.BUSINESS_BOT_ID,
      burstRepo
    );
    const handler = new AiReplyBurstReadyHandler(
      burstRepo,
      personalityRepo,
      learningSignalRepo,
      draftGenerationRepo,
      aiProvider,
      outboxQueue,
      briefRepo,
      {
        repo: rateLimitRepo,
        ownerLimit24h: env.AI_RATE_LIMIT_OWNER_24H,
        contactLimit24h: env.AI_RATE_LIMIT_CONTACT_24H
      },
      env.GEMINI_TEMPERATURE,
      outboxDispatcher,
      (p) => this.state.waitUntil(p)
    );
    this.burstReadyHandler = handler;

    const sqlAdapter: BurstSqlAdapter = {
      exec: (query, ...bindings) => {
        const cursor = this.state.storage.sql.exec(query, ...bindings);
        return {
          toArray: () => cursor.toArray() as never[],
          rowsWritten: cursor.rowsWritten
        };
      },
      transaction: (fn) => this.state.storage.transactionSync(fn)
    };

    const alarmAdapter: BurstAlarmAdapter = {
      getAlarm: () => this.state.storage.getAlarm(),
      setAlarm: (scheduledTimeMs) => this.state.storage.setAlarm(scheduledTimeMs),
      deleteAlarm: () => this.state.storage.deleteAlarm()
    };

    this.coordinator = new ChatBurstCoordinator(
      sqlAdapter,
      alarmAdapter,
      burstRepo,
      handler,
      undefined,
      notificationDispatcher
    );
  }

  getBurstReadyHandler(): BurstReadyHandler {
    return this.burstReadyHandler;
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const body = await request.json();

    if (url.pathname === "/enqueue") {
      const result = await this.coordinator.handleEnqueueContactMessage(
        body as BurstDispatchEvent
      );
      return Response.json(result);
    }

    if (url.pathname === "/cancel") {
      const result = await this.coordinator.handleCancel(body as BurstCancelEvent);
      return Response.json(result);
    }

    if (url.pathname === "/recover") {
      const result = await this.coordinator.handleRecover(
        body as BurstRecoveryEvent
      );
      return Response.json(result);
    }

    return new Response("Not Found", { status: 404 });
  }

  async alarm(): Promise<void> {
    await this.coordinator.handleAlarm();
  }
}
