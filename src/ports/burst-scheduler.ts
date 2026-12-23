export interface BurstDispatchEvent {
  outboxEventId: string;
  ownerId: string;
  businessConnectionId: string;
  contactId: string;
  messageId: string;
  generation: number;
  receivedAtMs: number;
  burstStartedAtMs: number;
  scheduledReplyAtMs: number;
  maxWaitAtMs: number;
  isUrgent: boolean;
}

export interface BurstCancelEvent {
  outboxEventId: string;
  ownerId: string;
  businessConnectionId: string;
  contactId: string;
  generation: number;
  cancelledAtMs: number;
  reason?: "OWNER_MANUAL" | "CONNECTION_DISABLED";
}

export interface BurstRecoveryEvent {
  ownerId: string;
  businessConnectionId: string;
  contactId: string;
  expectedGeneration: number;
  burstStartedAtMs: number | null;
  scheduledReplyAtMs: number | null;
  maxWaitAtMs: number | null;
  isUrgent: boolean;
}

export interface BurstDispatchResult {
  outcome: "ACCEPTED" | "DEFERRED_NO_SCHEDULER";
  deduplicated?: boolean;
}

/**
 * Runtime-agnostic port for scheduling/cancelling per-conversation bursts.
 * Implemented by Cloudflare Durable Objects (`ChatBurstDO`) in Workers (Phase 3A).
 */
export interface BurstScheduler {
  enqueueContactMessage(event: BurstDispatchEvent): Promise<BurstDispatchResult>;
  cancelForOwnerReply(event: BurstCancelEvent): Promise<BurstDispatchResult>;
  recoverOverdueBurst(event: BurstRecoveryEvent): Promise<BurstDispatchResult>;
}
