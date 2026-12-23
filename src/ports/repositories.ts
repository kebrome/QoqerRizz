import type { TransactionHandle } from "../db/index.js";
import type {
  BotType,
  BriefStatus,
  BurstStatus,
  BusinessBotRights,
  BusinessConnectionStatus,
  ConfigNotificationKind,
  ConfigNotificationStatus,
  InteractionState,
  LearningJobScope,
  LearningSignalType,
  OnboardingStep,
  OutboxEventType,
  OutboxStatus,
  OwnerStatus,
  ReplyDraftStatus,
  ReplyMode,
  SenderRole
} from "../domain/types.js";
import type {
  TelegramBusinessConnection,
  TelegramDeletedBusinessMessages,
  TelegramMessage
} from "../telegram/schemas.js";

export interface OwnerRecord {
  id: string;
  telegramUserId: number;
  username: string | null;
  displayName: string | null;
  configChatId: number | null;
  status: OwnerStatus;
  onboardingStep: OnboardingStep;
  interactionStateJson: InteractionState | null;
  replyMode: ReplyMode;
  defaultNewContactTone: string;
  burstWindowSec: number;
  maxWaitSec: number;
  autoPauseOnOwnerReplyMin: number;
  urgentKeywords: string[];
  consentVersion: string | null;
  consentedAt: Date | null;
}

export interface BusinessConnectionRecord {
  id: string;
  ownerId: string | null;
  telegramUserId: number;
  telegramConnectionId: string;
  userChatId: number;
  status: BusinessConnectionStatus;
  isEnabled: boolean;
  assistantEnabled: boolean;
  label: string | null;
  rightsJson: BusinessBotRights;
  lastConnectionUpdateId: number;
}

export interface ConnectionStateSnapshot {
  status: BusinessConnectionStatus;
  isEnabled: boolean;
  canReply: boolean;
}

export interface OutboxEventRecord {
  id: string;
  ownerId: string | null;
  contactId: string | null;
  businessConnectionId: string | null;
  replyDraftId: string | null;
  eventType: OutboxEventType;
  payloadJson: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  leaseToken: string | null;
  leaseUntil: Date | null;
}

export interface ConfigNotificationRecord {
  id: string;
  ownerId: string;
  chatId: number;
  idempotencyKey: string;
  kind: ConfigNotificationKind;
  targetTelegramMessageId: number | null;
  payloadJson: Record<string, unknown>;
  status: ConfigNotificationStatus;
  attempts: number;
  leaseToken: string | null;
  leaseUntil: Date | null;
}

export interface DeletionReceiptRecord {
  id: string;
  configChatId: number;
  status: ConfigNotificationStatus;
  attempts: number;
  leaseToken: string | null;
  leaseUntil: Date | null;
}

export interface IngestConnectionResult {
  deduplicated: boolean;
  stale: boolean;
  suppressed: boolean;
  reactivationNotificationId: string | null;
  outboxEventId: string | null;
  connectionId: string | null;
}

export interface IngestMessageResult {
  deduplicated: boolean;
  staged: boolean;
  suppressed: boolean;
  eligible: boolean;
  outboxEventId: string | null;
  outboxEventIds?: string[];
  reconciledDraftId: string | null;
  configNotificationId?: string | null;
  stagedBriefId?: string | null;
  readReceipt?: {
    businessConnectionId: string;
    chatId: number;
    messageId: number;
  } | null;
}

export interface IngestMutationResult {
  deduplicated: boolean;
  staged: boolean;
  suppressed: boolean;
  updatedCount: number;
  queuedMutationCount: number;
}

export interface EnqueueNotificationInput {
  ownerId: string;
  chatId: number;
  idempotencyKey: string;
  kind: ConfigNotificationKind;
  targetTelegramMessageId?: number | null;
  payloadJson: Record<string, unknown>;
}

export interface OwnerRepository {
  findById(ownerId: string): Promise<OwnerRecord | null>;
  findByTelegramUserId(telegramUserId: number): Promise<OwnerRecord | null>;
  isDeletedAccount(telegramUserId: number): Promise<boolean>;
  upsertOnStartAtomically(input: {
    updateId: number;
    telegramUserId: number;
    chatId: number;
    username: string | null;
    displayName: string | null;
    buildNotification: (
      owner: OwnerRecord
    ) => Omit<EnqueueNotificationInput, "ownerId" | "chatId">;
  }): Promise<{
    deduplicated: boolean;
    deletedTombstone: boolean;
    owner: OwnerRecord | null;
    notificationId: string | null;
  }>;
  reregisterDeletedOwnerAtomically(input: {
    updateId: number;
    telegramUserId: number;
    chatId: number;
    username: string | null;
    displayName: string | null;
    consentVersion: string;
    notification: Omit<EnqueueNotificationInput, "ownerId" | "chatId">;
  }): Promise<{
    deduplicated: boolean;
    owner: OwnerRecord | null;
    notificationId: string | null;
  }>;
  completeConsentAndAdvanceAtomically(input: {
    updateId: number;
    ownerId: string;
    consentVersion: string;
    notification: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<{ deduplicated: boolean; notificationId: string | null }>;
  completeOnboardingAndLinkAtomically(input: {
    updateId: number;
    ownerId: string;
    defaultNewContactTone?: string;
    notification: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<{
    deduplicated: boolean;
    linkedConnectionIds: string[];
    notificationId: string | null;
  }>;
  upsertAndConsentFromMiniAppAtomically?(input: {
    telegramUserId: number;
    username: string | null;
    displayName: string | null;
    consentVersion: string;
  }): Promise<
    | { outcome: "DELETED" | "INELIGIBLE" }
    | { outcome: "CONSENTED"; owner: OwnerRecord; alreadyConsented: boolean }
  >;
  completeMiniAppOnboardingAndLinkAtomically?(input: {
    ownerId: string;
  }): Promise<
    | { outcome: "NOT_FOUND" | "INELIGIBLE" | "CONSENT_REQUIRED" | "NOT_CONNECTED" }
    | { outcome: "COMPLETED"; owner: OwnerRecord; linkedConnectionIds: string[] }
  >;
  updateSettingsAtomically(input: {
    updateId?: number;
    ownerId: string;
    patch: Partial<{
      status: OwnerStatus;
      replyMode: ReplyMode;
      defaultNewContactTone: string;
      burstWindowSec: number;
      maxWaitSec: number;
      autoPauseOnOwnerReplyMin: number;
      urgentKeywords: string[];
      interactionStateJson: InteractionState | null;
    }>;
    auditAction?: string;
    notification?: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<{ deduplicated: boolean; notificationId: string | null }>;
  deleteOwnerDataAtomically(input: {
    updateId: number;
    ownerId: string;
  }): Promise<{
    deduplicated: boolean;
    deleted: boolean;
    receiptId: string | null;
    configChatId: number | null;
  }>;
}

export interface BusinessConnectionRepository {
  findByTelegramConnectionId(
    telegramConnectionId: string
  ): Promise<BusinessConnectionRecord | null>;
  listByOwnerId(ownerId: string): Promise<BusinessConnectionRecord[]>;
  linkUnownedConnectionsForOwner?(ownerId: string): Promise<void>;
  setAssistantEnabledAtomically(input: {
    updateId: number;
    ownerId: string;
    connectionId: string;
    assistantEnabled: boolean;
    notification: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<{
    deduplicated: boolean;
    updated: boolean;
    notificationId: string | null;
  }>;
  reactivatePendingConnectionAtomically(input: {
    updateId: number;
    ownerId: string;
    telegramConnectionId: string;
    notification: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<{
    deduplicated: boolean;
    reactivated: boolean;
    notificationId: string | null;
  }>;
  rejectPendingReactivationAtomically(input: {
    updateId: number;
    ownerId: string;
    telegramConnectionId: string;
    notification: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<{
    deduplicated: boolean;
    removed: boolean;
    notificationId: string | null;
  }>;
  acquireReplayLease(
    connectionId: string,
    leaseToken: string,
    leaseDurationSec: number
  ): Promise<boolean>;
  releaseReplayLease(connectionId: string, leaseToken: string): Promise<void>;
}

export interface NotificationRepository {
  enqueue(input: EnqueueNotificationInput): Promise<string | null>;
  claimNotificationForSend(
    notificationId: string,
    leaseToken: string,
    leaseDurationSec: number
  ): Promise<ConfigNotificationRecord | null>;
  markNotificationSent(
    notificationId: string,
    leaseToken: string,
    telegramMessageId: number
  ): Promise<boolean>;
  markNotificationRetryable429(
    notificationId: string,
    leaseToken: string,
    retryAfterSec: number,
    maxAttempts: number,
    description: string
  ): Promise<{ markedPermanent: boolean }>;
  markNotificationPermanentFailure(
    notificationId: string,
    leaseToken: string,
    error: string
  ): Promise<boolean>;
  markNotificationUncertain(
    notificationId: string,
    leaseToken: string,
    reason: string
  ): Promise<boolean>;
  findPendingNotifications(limit: number): Promise<ConfigNotificationRecord[]>;
  markStaleConfirmationNotificationTerminal?(
    notificationId: string,
    reason: string
  ): Promise<boolean>;
  recoverExpiredSendingNotifications(): Promise<number>;
  countUncertainNotificationsForOwner(ownerId: string): Promise<number>;

  claimDeletionReceiptForSend(
    receiptId: string,
    leaseToken: string,
    leaseDurationSec: number
  ): Promise<DeletionReceiptRecord | null>;
  markDeletionReceiptSent(
    receiptId: string,
    leaseToken: string,
    telegramMessageId: number
  ): Promise<boolean>;
  markDeletionReceiptRetryable429(
    receiptId: string,
    leaseToken: string,
    retryAfterSec: number,
    maxAttempts: number,
    description: string
  ): Promise<{ markedPermanent: boolean }>;
  markDeletionReceiptPermanentFailure(
    receiptId: string,
    leaseToken: string,
    error: string
  ): Promise<boolean>;
  markDeletionReceiptUncertain(
    receiptId: string,
    leaseToken: string,
    reason: string
  ): Promise<boolean>;
  findPendingDeletionReceipts(limit: number): Promise<DeletionReceiptRecord[]>;
  recoverExpiredSendingReceipts(): Promise<number>;
  purgeExpiredDeletionReceipts(now?: Date): Promise<number>;
}

export interface DraftSendAuthorizationResult {
  outcome:
    | "AUTHORIZED"
    | "SKIPPED"
    | "ACTIVE_LEASE_CONTENTION"
    | "CANCELLED_INELIGIBLE";
  draft?: {
    id: string;
    ownerId: string;
    contactId: string;
    businessConnectionId: string;
    telegramConnectionId: string;
    contactTelegramChatId: number;
    draftText: string;
    replyToTelegramMsgId: number | null;
    attemptCount: number;
  };
  cancelNotificationId?: string | null;
}

export interface DraftSendRepository {
  authorizeDraftSendAtomically(input: {
    outboxEventId: string;
    outboxLeaseToken: string;
    draftId: string;
    sendLeaseToken: string;
    leaseDurationSec: number;
  }): Promise<DraftSendAuthorizationResult>;
  markDraftSentAtomically(input: {
    outboxEventId: string;
    outboxLeaseToken: string;
    draftId: string;
    sendLeaseToken: string;
    telegramMessageId: number;
  }): Promise<boolean>;
  handleDraft429Atomically(input: {
    outboxEventId: string;
    outboxLeaseToken: string;
    draftId: string;
    sendLeaseToken: string;
    retryAfterSec: number;
    maxAttempts: number;
    description: string;
  }): Promise<{ markedPermanent: boolean }>;
  handleDraftPermanentFailureAtomically(input: {
    outboxEventId: string;
    outboxLeaseToken: string;
    draftId: string;
    sendLeaseToken: string;
    is24hWindowRejection: boolean;
    error: string;
  }): Promise<{ notificationId: string | null }>;
  handleDraftUncertainAtomically(input: {
    outboxEventId: string;
    outboxLeaseToken: string;
    draftId: string;
    sendLeaseToken: string;
    reason: string;
  }): Promise<boolean>;
  reactivateDueRetryAtomically(input: {
    outboxEventId: string;
    draftId: string;
  }): Promise<{ reactivated: boolean }>;
  findDueWaitingRetries(
    limit: number
  ): Promise<Array<{ outboxEventId: string; draftId: string }>>;
  recoverExpiredSendingDrafts(): Promise<number>;
}

export interface OutboxRepository {
  claimWithLease(
    outboxEventId: string,
    leaseToken: string,
    leaseDurationSec: number
  ): Promise<OutboxEventRecord | null>;
  markDelivered(outboxEventId: string, leaseToken: string): Promise<boolean>;
  releaseDeferred(outboxEventId: string, leaseToken: string): Promise<boolean>;
  recordFailure(
    outboxEventId: string,
    leaseToken: string,
    errorMessage: string,
    maxAttempts: number,
    nextRetryAt: Date
  ): Promise<{ markedPermanent: boolean }>;
  findById(outboxEventId: string): Promise<OutboxEventRecord | null>;
  findPendingReady(limit: number): Promise<OutboxEventRecord[]>;
  processConnectionChangedAtomically(
    outboxEventId: string,
    leaseToken: string,
    leaseDurationSec: number
  ): Promise<{
    processed: boolean;
    reason: string;
    notificationId: string | null;
    haltedBursts: Array<{
      ownerId: string;
      businessConnectionId: string;
      contactId: string;
      generation: number;
    }>;
  }>;
  reconcileDlqEvent(
    outboxEventId: string,
    maxAttempts: number
  ): Promise<{
    action:
      | "ALREADY_RESOLVED"
      | "ACTIVE_LEASE"
      | "MARKED_PERMANENT"
      | "REQUEUED_FOR_CRON"
      | "NOT_FOUND";
  }>;
}

export type BurstClaimResult =
  | {
      outcome: "CLAIMED";
      burstId: string;
      generation: number;
      leaseToken: string;
      leaseUntil: Date;
      burstStartedAt: Date | null;
      isUrgent: boolean;
    }
  | {
      outcome: "ALREADY_PROCESSING";
      generation: number;
      leaseUntil: Date;
      remainingLeaseMs: number;
    }
  | {
      outcome: "STALE_OR_SUPERSEDED";
      currentGeneration: number;
      status: BurstStatus;
    }
  | {
      outcome: "INELIGIBLE";
      reason: string;
    }
  | {
      outcome: "NOT_PENDING";
      status: BurstStatus | null;
    }
  | {
      outcome: "RECOVERY_REQUIRED";
      generation: number;
      leaseUntil: Date | null;
    }
  | {
      outcome: "RETRYABLE_CONFLICT";
      reason: string;
    }
  | {
      outcome: "INTERNAL_STATE_ERROR";
      reason: string;
    };

export type AuthoritativeBurstStateResult =
  | { outcome: "ACTIVE_PROCESSING_LEASE"; generation: number }
  | { outcome: "PENDING_BURST"; generation: number }
  | { outcome: "EXPIRED_PROCESSING_LEASE"; generation: number }
  | { outcome: "SUPERSEDED"; currentGeneration: number; status: BurstStatus }
  | { outcome: "TERMINAL_OR_MISSING"; status: BurstStatus | null };

export type ValidateLeaseResult =
  | { valid: true; remainingLeaseMs: number }
  | { valid: false };

export interface BurstRepository {
  claimForProcessing(input: {
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
    expectedGeneration: number;
    leaseToken: string;
    leaseDurationSec: number;
  }): Promise<BurstClaimResult>;
  getAuthoritativeBurstState(input: {
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
    expectedGeneration: number;
  }): Promise<AuthoritativeBurstStateResult>;
  validateProcessingLease(input: {
    burstId: string;
    expectedGeneration: number;
    leaseToken: string;
  }): Promise<ValidateLeaseResult>;
  completeBurstProcessingAtomically(input: {
    burstId: string;
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
    expectedGeneration: number;
    leaseToken: string;
    auditMetadata: Record<string, unknown>;
  }): Promise<{ completed: boolean; messageCount: number }>;
  releaseProcessingOnFailure(input: {
    burstId: string;
    expectedGeneration: number;
    leaseToken: string;
  }): Promise<{ released: boolean }>;
  recordProcessingFailureAtomically?(input: {
    burstId: string;
    expectedGeneration: number;
    leaseToken: string;
    retryable: boolean;
    failureCode: string;
    failureReason: string;
    maxAttempts: number;
  }): Promise<{
    updated: boolean;
    terminal: boolean;
    attemptCount: number;
  }>;
  listNonDeletedBurstMessages(input: {
    burstId: string;
    expectedGeneration: number;
  }): Promise<
    Array<{
      id: string;
      telegramMessageId: number;
      text: string | null;
      sentAt: Date;
    }>
  >;
  listRecentConversationMessages(input: {
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
    limit?: number;
  }): Promise<
    Array<{
      id: string;
      telegramMessageId: number;
      senderRole: SenderRole;
      text: string | null;
      sentAt: Date;
    }>
  >;
  getConversationParticipantContext?(input: {
    ownerId: string;
    contactId: string;
  }): Promise<{
    ownerDefaultTone: string;
    contactDisplayName: string | null;
    contactUsername: string | null;
  } | null>;
  findOverdueBursts(limit: number): Promise<
    Array<{
      burstId: string;
      ownerId: string;
      businessConnectionId: string;
      contactId: string;
      status: BurstStatus;
      generation: number;
      burstStartedAt: Date | null;
      scheduledReplyAt: Date | null;
      maxWaitAt: Date | null;
      isUrgent: boolean;
    }>
  >;
  recoverExpiredProcessingBursts(limit: number): Promise<
    Array<{
      burstId: string;
      ownerId: string;
      businessConnectionId: string;
      contactId: string;
      generation: number;
      burstStartedAt: Date | null;
      scheduledReplyAt: Date | null;
      maxWaitAt: Date | null;
      isUrgent: boolean;
    }>
  >;
}

export interface ReplyDraftRepository {
  claimReadyForSend(ownerId: string, draftId: string): Promise<boolean>;
  transitionStatus(
    ownerId: string,
    draftId: string,
    nextStatus: ReplyDraftStatus,
    details?: { telegramMessageId?: number; lastError?: string }
  ): Promise<void>;
}

export interface IngestRepository {
  recordConfigUpdateAtomically(updateId: number): Promise<{ deduplicated: boolean }>;
  ingestBusinessConnectionAtomically(
    updateId: number,
    connection: TelegramBusinessConnection
  ): Promise<IngestConnectionResult>;
  ingestBusinessMessageAtomically(input: {
    updateId: number;
    message: TelegramMessage;
    businessBotId: number;
    insertProcessedUpdate?: boolean;
  }): Promise<IngestMessageResult>;
  ingestEditedBusinessMessageAtomically(input: {
    updateId: number;
    message: TelegramMessage;
    insertProcessedUpdate?: boolean;
  }): Promise<IngestMutationResult>;
  ingestDeletedBusinessMessagesAtomically(input: {
    updateId: number;
    deleted: TelegramDeletedBusinessMessages;
    insertProcessedUpdate?: boolean;
  }): Promise<IngestMutationResult>;
  replayPendingBatchForConnection(input: {
    connectionId: string;
    telegramConnectionId: string;
    leaseToken: string;
    businessBotId: number;
    limit: number;
  }): Promise<{ replayedCount: number; lostLease: boolean }>;
  findUnreplayedConnectionIds(limit: number): Promise<string[]>;
  purgeExpiredStagingRows(now?: Date): Promise<{
    deletedPendingMessages: number;
    deletedPendingMutations: number;
    deletedPendingReactivations: number;
  }>;
}

export interface OwnerPersonalityProfileRecord {
  id: string;
  ownerId: string;
  version: number;
  isActive: boolean;
  toneTraitsJson: Record<string, unknown>;
  boundariesJson: string[];
  knownFactsJson: string[];
  styleExamplesJson: string[];
  sourceSummary: string | null;
  createdAt: Date;
}

export interface SaveOwnerProfileInput {
  ownerId: string;
  toneTraitsJson: Record<string, unknown>;
  boundariesJson: string[];
  knownFactsJson: string[];
  styleExamplesJson: string[];
  sourceSummary: string | null;
  auditAction?: string;
}

export interface PersonalityRepository {
  getActiveProfile(ownerId: string): Promise<OwnerPersonalityProfileRecord | null>;
  getProfileVersion(
    ownerId: string,
    version: number
  ): Promise<OwnerPersonalityProfileRecord | null>;
  saveOwnerProfileAtomically(
    input: SaveOwnerProfileInput
  ): Promise<OwnerPersonalityProfileRecord>;
}

export interface LearningSignalRecord {
  id: string;
  ownerId: string;
  contactId: string | null;
  scope: LearningJobScope;
  signalType: LearningSignalType;
  idempotencyKey: string;
  payloadJson: Record<string, unknown>;
  processedAt: Date | null;
  createdAt: Date;
}

export interface OwnerLockContext {
  /**
   * Explicit transaction-lock precondition: caller must already hold
   * `pg_advisory_xact_lock(hashtextextended('owner_tg:' || ownerTelegramUserId, 0))`
   * in the active transaction before invoking `recordFeedbackTx`.
   */
  readonly ownerTelegramUserId: number;
  readonly ownerAdvisoryLockHeld: true;
}

export interface RecordFeedbackInput {
  ownerId: string;
  contactId: string | null;
  scope: LearningJobScope;
  signalType: LearningSignalType;
  sourceKey: string;
  payloadJson: Record<string, unknown>;
}

export interface LearningSignalRepository {
  recordFeedbackTx(
    tx: TransactionHandle,
    lockContext: OwnerLockContext,
    input: RecordFeedbackInput
  ): Promise<{ inserted: boolean; idempotencyKey: string; signalId: string | null }>;
  recordFeedbackAtomically(
    input: RecordFeedbackInput
  ): Promise<{ inserted: boolean; idempotencyKey: string; signalId: string | null }>;
  listRecentPartnerFeedback(input: {
    ownerId: string;
    contactId: string;
    limit?: number;
  }): Promise<LearningSignalRecord[]>;
}

export type CommitBurstDraftResult =
  | {
      outcome: "DRAFT_CREATED";
      draftId: string;
      notificationId: string | null;
    }
  | {
      outcome: "AUTO_SEND_QUEUED";
      draftId: string;
      outboxEventId: string;
    }
  | { outcome: "SKIPPED_NO_REPLY" }
  | { outcome: "SUPERSEDED" }
  | { outcome: "INELIGIBLE"; reason: string };

export type DraftDecisionResult =
  | {
      outcome: "APPROVED";
      outboxEventId: string;
      notificationId: string | null;
    }
  | {
      outcome: "REJECTED";
      notificationId: string | null;
    }
  | {
      outcome: "DEDUPLICATED";
    }
  | {
      outcome: "ALREADY_RESOLVED";
      currentStatus: ReplyDraftStatus | null;
    }
  | {
      outcome: "CANCELLED_INELIGIBLE";
      reason: string;
      notificationId: string | null;
    };

export interface MiniAppPendingDraftSummary {
  id: string;
  contactId: string;
  contactLabel: string;
  draftText: string;
  replyRationale: string | null;
  createdAt: Date;
  status: ReplyDraftStatus;
}

export interface DraftGenerationRepository {
  hasNoContactAcknowledgementSent?(input: {
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
  }): Promise<boolean>;
  listPendingDraftsForOwner?(
    ownerId: string,
    limit?: number
  ): Promise<MiniAppPendingDraftSummary[]>;
  getDraftDetailForOwner?(
    ownerId: string,
    draftId: string
  ): Promise<MiniAppPendingDraftSummary | null>;
  commitBurstDraftAtomically(input: {
    burstId: string;
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
    expectedGeneration: number;
    leaseToken: string;
    shouldReply: boolean;
    triggerMessageIds: string[];
    replyToTelegramMsgId: number | null;
    analysisJson: Record<string, unknown>;
    uncertaintyScore?: number;
    draftText: string | null;
    replyRationale?: string | null;
  }): Promise<CommitBurstDraftResult>;
  approveDraftAtomically(input: {
    updateId?: number;
    ownerId: string;
    draftId: string;
    notification?: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<DraftDecisionResult>;
  editAndApproveDraftAtomically(input: {
    updateId?: number;
    ownerId: string;
    draftId: string;
    editedText: string;
    sourceKey: string;
    notification?: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<DraftDecisionResult>;
  rejectDraftAtomically(input: {
    updateId?: number;
    ownerId: string;
    draftId: string;
    sourceKey: string;
    notification?: Omit<EnqueueNotificationInput, "ownerId">;
  }): Promise<DraftDecisionResult>;
}

export interface ConversationBriefRecord {
  id: string;
  ownerId: string;
  businessConnectionId: string | null;
  contactId: string | null;
  goal: string;
  desiredStyle: string;
  backgroundContext: string;
  boundaries: string;
  status: BriefStatus;
  claimedByMessageId: string | null;
  claimedAt: Date | null;
  confirmationExpiresAt: Date | null;
  expiresAt: Date;
  cancelledAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export type ConfirmBriefResult =
  | { outcome: "DEDUPLICATED" }
  | {
      outcome: "ACTIVATED";
      briefId: string;
      recipientLabel: string;
      resumedOutboxEventId: string | null;
      notificationId: string | null;
    }
  | {
      outcome:
        | "STALE"
        | "EXPIRED"
        | "CONFIRMATION_EXPIRED"
        | "CONFLICT_EXISTING_ACTIVE";
      currentStatus?: BriefStatus | null;
      notificationId: string | null;
    };

export type DeclineBriefResult =
  | { outcome: "DEDUPLICATED" }
  | { outcome: "DECLINED"; briefId: string; notificationId: string | null }
  | {
      outcome: "STALE" | "EXPIRED";
      currentStatus?: BriefStatus | null;
      notificationId: string | null;
    };

export interface ConversationBriefRepository {
  armBriefAtomically(input: {
    ownerId: string;
    goal: string;
    desiredStyle: string;
    backgroundContext: string;
    boundaries: string;
    ttlHours?: number;
  }): Promise<ConversationBriefRecord>;
  cancelArmedBriefAtomically(input: {
    ownerId: string;
    briefId?: string;
  }): Promise<{ cancelled: boolean }>;
  confirmBriefCandidateAtomically(input: {
    updateId: number;
    ownerId: string;
    briefId: string;
    chatId: number;
  }): Promise<ConfirmBriefResult>;
  declineBriefCandidateAtomically(input: {
    updateId: number;
    ownerId: string;
    briefId: string;
    chatId: number;
  }): Promise<DeclineBriefResult>;
  getArmedBriefForOwner(ownerId: string): Promise<ConversationBriefRecord | null>;
  getActiveBriefForConversation(input: {
    ownerId: string;
    businessConnectionId: string;
    contactId: string;
  }): Promise<ConversationBriefRecord | null>;
  isBriefPendingConfirmation?(briefId: string): Promise<boolean>;
  upsertContactBriefAtomically?(input: {
    ownerId: string;
    contactId: string;
    goal: string;
    desiredStyle: string;
    backgroundContext: string;
    boundaries: string;
  }): Promise<
    | { outcome: "UPSERTED"; brief: ConversationBriefRecord }
    | { outcome: "NOT_FOUND" | "NO_ACTIVE_CONNECTION" | "AMBIGUOUS_CONNECTION" }
  >;
  cancelBriefByIdAtomically?(input: {
    ownerId: string;
    briefId: string;
  }): Promise<{ cancelled: boolean }>;
}

export type AiQuotaCheckResult =
  | { allowed: true; ownerCount: number; contactCount: number }
  | {
      allowed: false;
      scope: "owner" | "contact";
      ownerCount: number;
      contactCount: number;
    };

export interface AiRateLimitRepository {
  consumeAiInferenceQuotaAtomically(input: {
    ownerId: string;
    contactId: string;
    burstId: string;
    burstGeneration: number;
    ownerLimit24h: number;
    contactLimit24h: number;
  }): Promise<AiQuotaCheckResult>;
}

export interface ContactSummaryRecord {
  id: string;
  displayName: string | null;
  username: string | null;
  isPaused: boolean;
  updatedAt: Date;
}

export interface MiniAppActiveBriefSummary {
  id: string;
  goal: string;
  desiredStyle: string;
  backgroundContext: string;
  boundaries: string;
  expiresAt: Date;
}

export interface MiniAppContactOverview {
  id: string;
  label: string;
  displayName: string | null;
  username: string | null;
  isPaused: boolean;
  updatedAt: Date;
  activeBrief: MiniAppActiveBriefSummary | null;
  pendingDraftCount: number;
}

export type ContactControlResult =
  | { outcome: "DEDUPLICATED" }
  | {
      outcome: "UPDATED" | "NOT_FOUND";
      contactId: string;
      isPaused: boolean;
      outboxEventIds: string[];
      notificationId: string | null;
    };

export interface ContactControlRepository {
  listContactsForOwner(
    ownerId: string,
    limit?: number
  ): Promise<ContactSummaryRecord[]>;
  listContactOverviewsForOwner?(
    ownerId: string,
    limit?: number
  ): Promise<MiniAppContactOverview[]>;
  getContactOverviewForOwner?(
    ownerId: string,
    contactId: string
  ): Promise<MiniAppContactOverview | null>;
  setContactManualTakeoverAtomically(input: {
    updateId?: number;
    ownerId: string;
    contactId: string;
    chatId?: number;
  }): Promise<ContactControlResult>;
  resumeContactAiAtomically(input: {
    updateId?: number;
    ownerId: string;
    contactId: string;
    chatId?: number;
  }): Promise<ContactControlResult>;
}
