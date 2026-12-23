export type OwnerStatus = "ONBOARDING" | "ACTIVE" | "PAUSED" | "DELETED";
export type OnboardingStep = "CONSENT_PENDING" | "TONE_SETUP" | "COMPLETED";
export type ReplyMode = "AUTO" | "APPROVAL";
export type BotType = "CONFIG" | "BUSINESS";

export type BusinessConnectionStatus =
  | "PENDING_ONBOARDING"
  | "INSUFFICIENT_PERMISSIONS"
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
  | "CANCELLED_BY_OWNER"
  | "FAILED";

export type OutboxEventType =
  | "CONTACT_MSG"
  | "OWNER_MANUAL"
  | "CONNECTION_CHANGED"
  | "SEND_DRAFT";

export type OutboxStatus =
  | "PENDING"
  | "WAITING_RETRY"
  | "DELIVERED"
  | "CANCELLED"
  | "FAILED_PERMANENT";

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

export type ConfigNotificationStatus =
  | "PENDING"
  | "SENDING"
  | "SENT"
  | "FAILED_RETRYABLE"
  | "FAILED_PERMANENT"
  | "DELIVERY_UNKNOWN";

export type ConfigNotificationKind = "SEND_MESSAGE" | "EDIT_MESSAGE";

export type PersonalityProposalStatus = "PENDING" | "APPROVED" | "REJECTED";

export type LearningJobScope = "CONTACT_ADAPTATION" | "GLOBAL_STYLE";

export type LearningJobStatus =
  | "PENDING"
  | "RUNNING"
  | "COMPLETED"
  | "FAILED_PERMANENT";

export type LearningSignalType =
  | "OWNER_MANUAL"
  | "DRAFT_EDITED"
  | "DRAFT_REJECTED";

export type BriefStatus =
  | "ARMED"
  | "PENDING_CONFIRMATION"
  | "ACTIVE"
  | "CANCELLED"
  | "EXPIRED";

export interface BusinessBotRights {
  canReply: boolean;
  canReadMessages: boolean;
  canDeleteSentMessages: boolean;
  canDeleteAllMessages: boolean;
}

export interface InteractionState {
  awaiting?:
    | "CUSTOM_TONE"
    | "URGENT_KEYWORDS"
    | "TIMING_BURST_SEC"
    | "TIMING_MAX_WAIT_SEC"
    | "TIMING_OWNER_PAUSE_MIN"
    | "PERSONALITY_EXAMPLES"
    | "PERSONALITY_BOUNDARIES"
    | "PERSONALITY_FACTS"
    | "EDIT_DRAFT"
    | "UNCERTAINTY_THRESHOLD"
    | "BRIEF_GOAL"
    | "BRIEF_STYLE"
    | "BRIEF_CONTEXT"
    | "BRIEF_BOUNDARIES"
    | "PROFILE_WIZARD"
    | "PROFILE_EDIT_FIELD";
  expiresAtIso?: string;
  draftId?: string;
  briefDraft?: {
    goal?: string;
    desiredStyle?: string;
    backgroundContext?: string;
  };
  profileWizardField?: string;
  profileWizardSkipped?: string[];
  profileEditField?: string;
  /** Persistent Telegram Business connection walkthrough step (1..7); does not expire. */
  connectionWalkthroughStep?: number;
  /** Walkthrough version (2 = Settings -> Account -> Chat Automation). */
  connectionWalkthroughVersion?: number;
}
