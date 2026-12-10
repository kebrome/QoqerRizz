import type {
  BurstCancelEvent,
  BurstDispatchEvent,
  BurstDispatchResult,
  BurstScheduler
} from "../ports/burst-scheduler.js";

/**
 * Phase 1 placeholder scheduler.
 * Intentionally returns `DEFERRED_NO_SCHEDULER` so CONTACT_MSG and OWNER_MANUAL
 * outbox events remain `PENDING` in PostgreSQL until Phase 3 Durable Objects exist.
 */
export class DeferredBurstScheduler implements BurstScheduler {
  async enqueueContactMessage(
    _event: BurstDispatchEvent
  ): Promise<BurstDispatchResult> {
    return { outcome: "DEFERRED_NO_SCHEDULER" };
  }

  async cancelForOwnerReply(
    _event: BurstCancelEvent
  ): Promise<BurstDispatchResult> {
    return { outcome: "DEFERRED_NO_SCHEDULER" };
  }

  async recoverOverdueBurst(
    _ownerId: string,
    _contactId: string,
    _expectedGeneration: number
  ): Promise<BurstDispatchResult> {
    return { outcome: "DEFERRED_NO_SCHEDULER" };
  }
}
