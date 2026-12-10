import type {
  BotType,
  BurstStatus,
  BusinessBotRights,
  BusinessConnectionStatus,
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
  configChatId: number | null;
  status: OwnerStatus;
  replyMode: ReplyMode;
  burstWindowSec: number;
  maxWaitSec: number;
  autoPauseOnOwnerReplyMin: number;
  urgentKeywords: string[];
  consentVersion: string | null;
}

export interface BusinessConnectionRecord {
  id: string;
  ownerId: string | null;
  telegramUserId: number;
  telegramConnectionId: string;
  userChatId: number;
  status: BusinessConnectionStatus;
  isEnabled: boolean;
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
  eventType: OutboxEventType;
  payloadJson: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  leaseToken: string | null;
  leaseUntil: Date | null;
}

export interface IngestConnectionResult {
  deduplicated: boolean;
  stale: boolean;
  outboxEventId: string | null;
  connectionId: string | null;
}

export interface IngestMessageResult {
  deduplicated: boolean;
  staged: boolean;
  eligible: boolean;
  outboxEventId: string | null;
  reconciledDraftId: string | null;
}

export interface IngestMutationResult {
  deduplicated: boolean;
  staged: boolean;
  updatedCount: number;
  queuedMutationCount: number;
}

export interface PendingReplayRow {
  id: string;
  telegramConnectionId: string;
  telegramUserId: number;
  telegramChatId: number;
  telegramMessageId: number | null;
  updateType: "MESSAGE" | "EDIT" | "DELETE";
  rawUpdateId: number;
  payloadJson: Record<string, unknown>;
}

export interface OwnerRepository {
  findById(ownerId: string): Promise<OwnerRecord | null>;
  findByTelegramUserId(telegramUserId: number): Promise<OwnerRecord | null>;
}

export interface BusinessConnectionRepository {
  findByTelegramConnectionId(
    telegramConnectionId: string
  ): Promise<BusinessConnectionRecord | null>;
  acquireReplayLease(
    connectionId: string,
    leaseToken: string,
    leaseDurationSec: number
  ): Promise<boolean>;
  releaseReplayLease(connectionId: string, leaseToken: string): Promise<void>;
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
  ): Promise<{ processed: boolean; reason: string }>;
  reconcileDlqEvent(
    outboxEventId: string,
    maxAttempts: number
  ): Promise<{ action: "ALREADY_RESOLVED" | "ACTIVE_LEASE" | "MARKED_PERMANENT" | "REQUEUED_FOR_CRON" | "NOT_FOUND" }>;
}

export interface BurstRepository {
  claimForProcessing(
    ownerId: string,
    contactId: string,
    expectedGeneration: number
  ): Promise<boolean>;
  findOverdueBursts(limit: number): Promise<
    Array<{
      ownerId: string;
      contactId: string;
      status: BurstStatus;
      generation: number;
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
  purgeExpiredStagingRows(now?: Date): Promise<{
    deletedPendingMessages: number;
    deletedPendingMutations: number;
  }>;
}
