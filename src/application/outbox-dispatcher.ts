import { DEFAULT_TIMING } from "../config/defaults.js";
import type { BurstScheduler } from "../ports/burst-scheduler.js";
import type {
  BurstRepository,
  IngestRepository,
  OutboxRepository
} from "../ports/repositories.js";
import type { DraftSendService } from "./draft-send-service.js";
import type { NotificationDispatcher } from "./notification-dispatcher.js";
import type { PendingReplayService } from "./pending-replay-service.js";

export interface RetryQueueProducer {
  send(message: { outboxEventId: string }): Promise<unknown>;
}

export type DispatchOutcome =
  | "DELIVERED"
  | "DEFERRED"
  | "ACTIVE_LEASE_ACK"
  | "SKIPPED"
  | "RETRY_SCHEDULED"
  | "FAILED_PERMANENT";

const LEASE_DURATION_SEC = 30;

export function computeBackoffMs(attemptsAlreadyMade: number): number {
  const baseMs = 30_000 * Math.pow(2, Math.max(0, attemptsAlreadyMade));
  const cappedMs = Math.min(baseMs, 15 * 60 * 1000);
  const jitterMs = Math.floor(Math.random() * 5_000);
  return cappedMs + jitterMs;
}

export class OutboxDispatcher {
  constructor(
    private readonly outboxRepo: OutboxRepository,
    private readonly burstScheduler: BurstScheduler,
    private readonly retryQueue?: RetryQueueProducer,
    private readonly ingestRepo?: IngestRepository,
    private readonly notificationDispatcher?: NotificationDispatcher,
    private readonly pendingReplayService?: PendingReplayService,
    private readonly draftSendService?: DraftSendService,
    private readonly businessBotId?: number,
    private readonly burstRepo?: BurstRepository
  ) {}

  async dispatchWithQueueFallback(outboxEventId: string): Promise<DispatchOutcome> {
    try {
      const outcome = await this.dispatchById(outboxEventId, "waitUntil");
      if (outcome === "RETRY_SCHEDULED" && this.retryQueue) {
        await this.retryQueue.send({ outboxEventId });
      }
      return outcome;
    } catch (error) {
      if (this.retryQueue) {
        try {
          await this.retryQueue.send({ outboxEventId });
        } catch {
          // Leave PENDING in PostgreSQL for 30-minute Recovery Cron
        }
      }
      throw error;
    }
  }

  async dispatchById(
    outboxEventId: string,
    source: "waitUntil" | "queue" | "cron"
  ): Promise<DispatchOutcome> {
    const dispatchTotalStart = performance.now();
    const findStart = performance.now();
    const existing = await this.outboxRepo.findById(outboxEventId);
    const findMs = Math.round(performance.now() - findStart);
    if (!existing) {
      return "SKIPPED";
    }

    if (existing.status !== "PENDING") {
      return "SKIPPED";
    }

    if (
      existing.leaseUntil &&
      existing.leaseUntil.getTime() > Date.now()
    ) {
      // Active lease held by another worker: ack Queue cleanly without burning retries
      return source === "queue" ? "ACTIVE_LEASE_ACK" : "SKIPPED";
    }

    const leaseToken = crypto.randomUUID();
    const logTiming = (
      eventType: string,
      outcome: DispatchOutcome,
      claimMs: number,
      workMs: number
    ) => {
      console.info(
        JSON.stringify({
          stage: "outbox_dispatch_timing",
          source,
          eventType,
          outcome,
          findMs,
          claimMs,
          workMs,
          totalMs: Math.round(performance.now() - dispatchTotalStart)
        })
      );
    };

    if (existing.eventType === "CONNECTION_CHANGED") {
      const res = await this.outboxRepo.processConnectionChangedAtomically(
        outboxEventId,
        leaseToken,
        LEASE_DURATION_SEC
      );
      if (res.haltedBursts.length > 0) {
        await Promise.allSettled(
          res.haltedBursts.map((burst) =>
            this.burstScheduler.cancelForOwnerReply({
              outboxEventId: `${outboxEventId}:halt:${burst.contactId}`,
              ownerId: burst.ownerId,
              businessConnectionId: burst.businessConnectionId,
              contactId: burst.contactId,
              generation: burst.generation,
              cancelledAtMs: Date.now(),
              reason: "CONNECTION_DISABLED"
            })
          )
        );
      }
      if (res.notificationId && this.notificationDispatcher) {
        await this.notificationDispatcher.dispatchNotification(res.notificationId);
      }
      return res.processed ? "DELIVERED" : "SKIPPED";
    }

    const claimStart = performance.now();
    const claimed = await this.outboxRepo.claimWithLease(
      outboxEventId,
      leaseToken,
      LEASE_DURATION_SEC
    );
    const claimMs = Math.round(performance.now() - claimStart);

    if (!claimed) {
      if (source === "queue") {
        const recheck = await this.outboxRepo.findById(outboxEventId);
        if (
          recheck?.status === "PENDING" &&
          recheck.leaseUntil &&
          recheck.leaseUntil.getTime() > Date.now()
        ) {
          return "ACTIVE_LEASE_ACK";
        }
      }
      return "SKIPPED";
    }

    const workStart = performance.now();
    try {
      if (claimed.eventType === "SEND_DRAFT") {
        if (!claimed.replyDraftId) {
          throw new Error(
            `SEND_DRAFT outbox event ${claimed.id} is missing replyDraftId`
          );
        }
        if (!this.draftSendService) {
          throw new Error(
            `DraftSendService is required to dispatch SEND_DRAFT outbox event ${claimed.id}`
          );
        }

        const sendOutcome = await this.draftSendService.executeAuthorizedDraftSend({
          outboxEventId: claimed.id,
          outboxLeaseToken: leaseToken,
          draftId: claimed.replyDraftId
        });

        const workMs = Math.round(performance.now() - workStart);
        let mappedOutcome: DispatchOutcome;
        switch (sendOutcome) {
          case "SENT":
            mappedOutcome = "DELIVERED";
            break;
          case "RETRY_WAITING":
            mappedOutcome = "RETRY_SCHEDULED";
            break;
          case "FAILED_PERMANENT":
            mappedOutcome = "FAILED_PERMANENT";
            break;
          case "CANCELLED_INELIGIBLE":
          case "ACTIVE_LEASE_CONTENTION":
          case "SKIPPED":
          case "DELIVERY_UNKNOWN":
            mappedOutcome = "SKIPPED";
            break;
        }
        logTiming(claimed.eventType, mappedOutcome, claimMs, workMs);
        return mappedOutcome;
      }

      if (claimed.eventType === "CONTACT_MSG") {
        const payload = claimed.payloadJson as {
          businessConnectionId?: string;
          messageId: string;
          generation: number;
          receivedAtMs: number;
          burstStartedAtMs?: number;
          scheduledReplyAtMs?: number;
          maxWaitAtMs?: number;
          isUrgent: boolean;
        };

        const businessConnectionId =
          payload.businessConnectionId ?? claimed.businessConnectionId!;

        const result = await this.burstScheduler.enqueueContactMessage({
          outboxEventId: claimed.id,
          ownerId: claimed.ownerId!,
          businessConnectionId,
          contactId: claimed.contactId!,
          messageId: payload.messageId,
          generation: payload.generation,
          receivedAtMs: payload.receivedAtMs,
          burstStartedAtMs: payload.burstStartedAtMs ?? payload.receivedAtMs,
          scheduledReplyAtMs:
            payload.scheduledReplyAtMs ??
            payload.receivedAtMs + DEFAULT_TIMING.burstWindowSec * 1000,
          maxWaitAtMs:
            payload.maxWaitAtMs ??
            payload.receivedAtMs + DEFAULT_TIMING.maxWaitSec * 1000,
          isUrgent: payload.isUrgent
        });

        if (result.outcome === "ACCEPTED") {
          await this.outboxRepo.markDelivered(claimed.id, leaseToken);
          return "DELIVERED";
        }

        await this.outboxRepo.releaseDeferred(claimed.id, leaseToken);
        return "DEFERRED";
      }

      if (claimed.eventType === "OWNER_MANUAL") {
        const payload = claimed.payloadJson as {
          businessConnectionId?: string;
          generation: number;
          cancelledAtMs: number;
        };

        const businessConnectionId =
          payload.businessConnectionId ?? claimed.businessConnectionId!;

        const result = await this.burstScheduler.cancelForOwnerReply({
          outboxEventId: claimed.id,
          ownerId: claimed.ownerId!,
          businessConnectionId,
          contactId: claimed.contactId!,
          generation: payload.generation,
          cancelledAtMs: payload.cancelledAtMs,
          reason: "OWNER_MANUAL"
        });

        if (result.outcome === "ACCEPTED") {
          await this.outboxRepo.markDelivered(claimed.id, leaseToken);
          return "DELIVERED";
        }

        await this.outboxRepo.releaseDeferred(claimed.id, leaseToken);
        return "DEFERRED";
      }

      return "SKIPPED";
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Unknown dispatch error";
      const nextRetryAt = new Date(
        Date.now() + computeBackoffMs(claimed.attempts)
      );
      const failure = await this.outboxRepo.recordFailure(
        claimed.id,
        leaseToken,
        message,
        DEFAULT_TIMING.outboxMaxAttempts,
        nextRetryAt
      );
      return failure.markedPermanent ? "FAILED_PERMANENT" : "RETRY_SCHEDULED";
    }
  }

  async runCronRecoverySweep(limit = 50): Promise<{
    scanned: number;
    delivered: number;
    deferred: number;
    purgedPendingMessages: number;
    purgedPendingMutations: number;
    purgedPendingReactivations: number;
    replayedConnections: number;
    recoveredProcessingBursts: number;
    recoveredOverdueBursts: number;
  }> {
    if (this.draftSendService) {
      await this.draftSendService.runDraftRecoverySweep(limit);
    }

    const pending = await this.outboxRepo.findPendingReady(limit);
    let delivered = 0;
    let deferred = 0;

    for (const event of pending) {
      const outcome = await this.dispatchById(event.id, "cron");
      if (outcome === "DELIVERED") {
        delivered += 1;
      } else if (outcome === "DEFERRED") {
        deferred += 1;
      }
    }

    let replayedConnections = 0;
    if (
      this.ingestRepo &&
      this.pendingReplayService &&
      this.businessBotId !== undefined
    ) {
      const connIds = await this.ingestRepo.findUnreplayedConnectionIds(20);
      for (const telegramConnectionId of connIds) {
        await this.pendingReplayService.replayForConnection({
          telegramConnectionId,
          businessBotId: this.businessBotId
        });
        replayedConnections += 1;
      }
    }

    if (this.notificationDispatcher) {
      await this.notificationDispatcher.runNotificationCronSweep(limit);
    }

    let recoveredProcessingBursts = 0;
    let recoveredOverdueBursts = 0;
    if (this.burstRepo) {
      const expiredBursts = await this.burstRepo.recoverExpiredProcessingBursts(limit);
      for (const burst of expiredBursts) {
        try {
          await this.burstScheduler.recoverOverdueBurst({
            ownerId: burst.ownerId,
            businessConnectionId: burst.businessConnectionId,
            contactId: burst.contactId,
            expectedGeneration: burst.generation,
            burstStartedAtMs: burst.burstStartedAt?.getTime() ?? null,
            scheduledReplyAtMs: burst.scheduledReplyAt?.getTime() ?? null,
            maxWaitAtMs: burst.maxWaitAt?.getTime() ?? null,
            isUrgent: burst.isUrgent
          });
          recoveredProcessingBursts += 1;
        } catch {
          // Left PENDING_BURST in PostgreSQL; next Cron sweep will re-schedule DO
        }
      }

      const overdueBursts = await this.burstRepo.findOverdueBursts(limit);
      for (const burst of overdueBursts) {
        try {
          await this.burstScheduler.recoverOverdueBurst({
            ownerId: burst.ownerId,
            businessConnectionId: burst.businessConnectionId,
            contactId: burst.contactId,
            expectedGeneration: burst.generation,
            burstStartedAtMs: burst.burstStartedAt?.getTime() ?? null,
            scheduledReplyAtMs: burst.scheduledReplyAt?.getTime() ?? null,
            maxWaitAtMs: burst.maxWaitAt?.getTime() ?? null,
            isUrgent: burst.isUrgent
          });
          recoveredOverdueBursts += 1;
        } catch {
          // Left PENDING_BURST in PostgreSQL; next Cron sweep will retry DO RPC
        }
      }
    }

    const purged = this.ingestRepo
      ? await this.ingestRepo.purgeExpiredStagingRows()
      : {
          deletedPendingMessages: 0,
          deletedPendingMutations: 0,
          deletedPendingReactivations: 0
        };

    return {
      scanned: pending.length,
      delivered,
      deferred,
      purgedPendingMessages: purged.deletedPendingMessages,
      purgedPendingMutations: purged.deletedPendingMutations,
      purgedPendingReactivations: purged.deletedPendingReactivations,
      replayedConnections,
      recoveredProcessingBursts,
      recoveredOverdueBursts
    };
  }
}
