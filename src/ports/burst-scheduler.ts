export interface BurstDispatchEvent {
  outboxEventId: string;
  ownerId: string;
  contactId: string;
  messageId: string;
  generation: number;
  receivedAtMs: number;
  isUrgent: boolean;
}

export interface BurstCancelEvent {
  outboxEventId: string;
  ownerId: string;
  contactId: string;
  generation: number;
  cancelledAtMs: number;
}

export interface BurstDispatchResult {
  outcome: "ACCEPTED" | "DEFERRED_NO_SCHEDULER";
  deduplicated?: boolean;
}

/**
 * Runtime-agnostic port for scheduling/cancelling per-contact bursts.
 * Implemented by Cloudflare Durable Objects in Workers (Phase 3), or an
 * in-process/Postgres scheduler in a traditional Node.js server.
 *
 * Phase 1 uses a deferred stub that returns `DEFERRED_NO_SCHEDULER` so
 * outbox events remain `PENDING` until a genuine durable handoff exists.
 */
export interface BurstScheduler {
  enqueueContactMessage(event: BurstDispatchEvent): Promise<BurstDispatchResult>;
  cancelForOwnerReply(event: BurstCancelEvent): Promise<BurstDispatchResult>;
  recoverOverdueBurst(
    ownerId: string,
    contactId: string,
    expectedGeneration: number
  ): Promise<BurstDispatchResult>;
}
