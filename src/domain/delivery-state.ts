import type { ReplyDraftStatus } from "./types.js";

export type DeliveryEvent =
  | { type: "REQUIRE_APPROVAL" }
  | { type: "MARK_READY_AUTO" }
  | { type: "OWNER_APPROVE" }
  | { type: "OWNER_REJECT" }
  | { type: "START_SEND" }
  | { type: "SEND_CONFIRMED" }
  | { type: "SEND_FAILED_RETRYABLE" }
  | { type: "SEND_FAILED_PERMANENT" }
  | { type: "SEND_OUTCOME_UNKNOWN" }
  | { type: "RETRY_DUE" }
  | { type: "ECHO_RECONCILED" }
  | { type: "OWNER_CONFIRMED_RETRY" }
  | { type: "STALE_SUPERSEDED" };

const ALLOWED_TRANSITIONS: Record<
  ReplyDraftStatus,
  Partial<Record<DeliveryEvent["type"], ReplyDraftStatus>>
> = {
  DRAFT_CREATED: {
    REQUIRE_APPROVAL: "PENDING_APPROVAL",
    MARK_READY_AUTO: "READY_TO_SEND",
    STALE_SUPERSEDED: "CANCELLED_STALE"
  },
  PENDING_APPROVAL: {
    OWNER_APPROVE: "READY_TO_SEND",
    OWNER_REJECT: "REJECTED",
    STALE_SUPERSEDED: "CANCELLED_STALE"
  },
  READY_TO_SEND: {
    START_SEND: "SENDING",
    STALE_SUPERSEDED: "CANCELLED_STALE"
  },
  SENDING: {
    SEND_CONFIRMED: "SENT",
    SEND_FAILED_RETRYABLE: "FAILED_RETRYABLE",
    SEND_FAILED_PERMANENT: "FAILED_PERMANENT",
    SEND_OUTCOME_UNKNOWN: "DELIVERY_UNKNOWN"
  },
  FAILED_RETRYABLE: {
    RETRY_DUE: "READY_TO_SEND",
    STALE_SUPERSEDED: "CANCELLED_STALE"
  },
  DELIVERY_UNKNOWN: {
    ECHO_RECONCILED: "SENT",
    // Explicit owner confirmation only; never automatic retry
    OWNER_CONFIRMED_RETRY: "READY_TO_SEND",
    OWNER_REJECT: "REJECTED"
  },
  SENT: {},
  FAILED_PERMANENT: {},
  REJECTED: {},
  CANCELLED_STALE: {}
};

export function canTransitionDeliveryState(
  current: ReplyDraftStatus,
  event: DeliveryEvent["type"]
): boolean {
  return ALLOWED_TRANSITIONS[current][event] !== undefined;
}

export function transitionDeliveryState(
  current: ReplyDraftStatus,
  event: DeliveryEvent
): ReplyDraftStatus {
  const next = ALLOWED_TRANSITIONS[current][event.type];
  if (!next) {
    throw new Error(
      `Invalid delivery state transition: cannot apply "${event.type}" from "${current}"`
    );
  }
  return next;
}

export function isAutomaticRetryPermitted(status: ReplyDraftStatus): boolean {
  return status === "FAILED_RETRYABLE";
}
