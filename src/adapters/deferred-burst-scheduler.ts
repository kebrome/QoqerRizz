import type {
  BurstCancelEvent,
  BurstDispatchEvent,
  BurstDispatchResult,
  BurstRecoveryEvent,
  BurstScheduler
} from "../ports/burst-scheduler.js";

/**
 * Fallback/test placeholder scheduler.
 * Intentionally returns `DEFERRED_NO_SCHEDULER` so CONTACT_MSG and OWNER_MANUAL
 * outbox events remain `PENDING` in PostgreSQL when no DO scheduler is wired.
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
    _event: BurstRecoveryEvent
  ): Promise<BurstDispatchResult> {
    return { outcome: "DEFERRED_NO_SCHEDULER" };
  }
}
