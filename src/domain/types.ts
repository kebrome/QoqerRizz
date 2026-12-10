export type OwnerStatus = "ONBOARDING" | "ACTIVE" | "PAUSED" | "DELETED";
export type ReplyMode = "AUTO" | "APPROVAL";
export type BotType = "CONFIG" | "BUSINESS";

export type BusinessConnectionStatus =
  | "PENDING_ONBOARDING"
  | "ACTIVE"
  | "DISABLED"
  | "DISCONNECTED";

export type SenderRole =
  | "CONTACT"
  | "OWNER_MANUAL"
  | "BOT_AUTO"
  | "AMBIGUOUS";

export type BurstStatus =
  | "IDLE"
  | "PENDING_BURST"
  | "PROCESSING"
  | "CANCELLED_BY_OWNER";

export type OutboxEventType =
  | "CONTACT_MSG"
  | "OWNER_MANUAL"
  | "CONNECTION_CHANGED";

export type OutboxStatus = "PENDING" | "DELIVERED" | "FAILED_PERMANENT";

export type ReplyDraftStatus =
  | "DRAFT_CREATED"
  | "PENDING_APPROVAL"
  | "READY_TO_SEND"
  | "SENDING"
  | "SENT"
  | "FAILED_RETRYABLE"
  | "FAILED_PERMANENT"
  | "DELIVERY_UNKNOWN"
  | "REJECTED"
  | "CANCELLED_STALE";

export type PersonalityProposalStatus = "PENDING" | "APPROVED" | "REJECTED";

export interface BusinessBotRights {
  canReply: boolean;
  canReadMessages: boolean;
  canDeleteSentMessages: boolean;
  canDeleteAllMessages: boolean;
}
