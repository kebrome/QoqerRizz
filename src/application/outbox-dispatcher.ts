import { DEFAULT_TIMING } from "../config/defaults.js";
import type { BurstScheduler } from "../ports/burst-scheduler.js";
import type { IngestRepository, OutboxRepository } from "../ports/repositories.js";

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
    private readonly ingestRepo?: IngestRepository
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
    const existing = await this.outboxRepo.findById(outboxEventId);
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

    if (existing.eventType === "CONNECTION_CHANGED") {
      const res = await this.outboxRepo.processConnectionChangedAtomically(
        outboxEventId,
        leaseToken,
        LEASE_DURATION_SEC
      );
      return res.processed ? "DELIVERED" : "SKIPPED";
    }

    const claimed = await this.outboxRepo.claimWithLease(
      outboxEventId,
      leaseToken,
      LEASE_DURATION_SEC
    );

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

    try {
      if (claimed.eventType === "CONTACT_MSG") {
        const payload = claimed.payloadJson as {
          messageId: string;
          generation: number;
          receivedAtMs: number;
          isUrgent: boolean;
        };

        const result = await this.burstScheduler.enqueueContactMessage({
          outboxEventId: claimed.id,
          ownerId: claimed.ownerId!,
          contactId: claimed.contactId!,
          messageId: payload.messageId,
          generation: payload.generation,
          receivedAtMs: payload.receivedAtMs,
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
          generation: number;
          cancelledAtMs: number;
        };

        const result = await this.burstScheduler.cancelForOwnerReply({
          outboxEventId: claimed.id,
          ownerId: claimed.ownerId!,
          contactId: claimed.contactId!,
          generation: payload.generation,
          cancelledAtMs: payload.cancelledAtMs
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
  }> {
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

    const purged = this.ingestRepo
      ? await this.ingestRepo.purgeExpiredStagingRows()
      : { deletedPendingMessages: 0, deletedPendingMutations: 0 };

    return {
      scanned: pending.length,
      delivered,
      deferred,
      purgedPendingMessages: purged.deletedPendingMessages,
      purgedPendingMutations: purged.deletedPendingMutations
    };
  }
}
