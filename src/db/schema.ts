import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  real,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid
} from "drizzle-orm/pg-core";
import type { BusinessBotRights, InteractionState } from "../domain/types.js";

export const ownerStatusEnum = pgEnum("owner_status", [
  "ONBOARDING",
  "ACTIVE",
  "PAUSED",
  "DELETED"
]);

export const onboardingStepEnum = pgEnum("onboarding_step", [
  "CONSENT_PENDING",
  "TONE_SETUP",
  "COMPLETED"
]);

export const replyModeEnum = pgEnum("reply_mode", ["AUTO", "APPROVAL"]);

export const botTypeEnum = pgEnum("bot_type", ["CONFIG", "BUSINESS"]);

export const businessConnectionStatusEnum = pgEnum(
  "business_connection_status",
  [
    "PENDING_ONBOARDING",
    "INSUFFICIENT_PERMISSIONS",
    "ACTIVE",
    "DISABLED",
    "DISCONNECTED"
  ]
);

export const senderRoleEnum = pgEnum("sender_role", [
  "CONTACT",
  "OWNER_MANUAL",
  "BOT_AUTO",
  "AMBIGUOUS"
]);

export const burstStatusEnum = pgEnum("burst_status", [
  "IDLE",
  "PENDING_BURST",
  "PROCESSING",
  "CANCELLED_BY_OWNER",
  "FAILED"
]);

export const outboxEventTypeEnum = pgEnum("outbox_event_type", [
  "CONTACT_MSG",
  "OWNER_MANUAL",
  "CONNECTION_CHANGED",
  "SEND_DRAFT"
]);

export const learningJobScopeEnum = pgEnum("learning_job_scope", [
  "CONTACT_ADAPTATION",
  "GLOBAL_STYLE"
]);

export const learningJobStatusEnum = pgEnum("learning_job_status", [
  "PENDING",
  "RUNNING",
  "COMPLETED",
  "FAILED_PERMANENT"
]);

export const learningSignalTypeEnum = pgEnum("learning_signal_type", [
  "OWNER_MANUAL",
  "DRAFT_EDITED",
  "DRAFT_REJECTED"
]);

export const briefStatusEnum = pgEnum("brief_status", [
  "ARMED",
  "PENDING_CONFIRMATION",
  "ACTIVE",
  "CANCELLED",
  "EXPIRED"
]);

export const outboxStatusEnum = pgEnum("outbox_status", [
  "PENDING",
  "WAITING_RETRY",
  "DELIVERED",
  "CANCELLED",
  "FAILED_PERMANENT"
]);

export const configNotificationStatusEnum = pgEnum(
  "config_notification_status",
  [
    "PENDING",
    "SENDING",
    "SENT",
    "FAILED_RETRYABLE",
    "FAILED_PERMANENT",
    "DELIVERY_UNKNOWN"
  ]
);

export const configNotificationKindEnum = pgEnum("config_notification_kind", [
  "SEND_MESSAGE",
  "EDIT_MESSAGE"
]);

export const replyDraftStatusEnum = pgEnum("reply_draft_status", [
  "DRAFT_CREATED",
  "PENDING_APPROVAL",
  "READY_TO_SEND",
  "SENDING",
  "SENT",
  "FAILED_RETRYABLE",
  "FAILED_PERMANENT",
  "DELIVERY_UNKNOWN",
  "REJECTED",
  "CANCELLED_STALE"
]);

export const personalityProposalStatusEnum = pgEnum(
  "personality_proposal_status",
  ["PENDING", "APPROVED", "REJECTED"]
);

export const pendingUpdateTypeEnum = pgEnum("pending_update_type", [
  "MESSAGE",
  "EDIT",
  "DELETE"
]);

export const mutationTypeEnum = pgEnum("mutation_type", ["EDIT", "DELETE"]);

export const owners = pgTable("owners", {
  id: uuid("id").defaultRandom().primaryKey(),
  telegramUserId: bigint("telegram_user_id", { mode: "number" })
    .notNull()
    .unique(),
  username: text("username"),
  displayName: text("display_name"),
  configChatId: bigint("config_chat_id", { mode: "number" }),
  status: ownerStatusEnum("status").notNull().default("ONBOARDING"),
  onboardingStep: onboardingStepEnum("onboarding_step")
    .notNull()
    .default("CONSENT_PENDING"),
  interactionStateJson: jsonb("interaction_state_json").$type<InteractionState | null>(),
  replyMode: replyModeEnum("reply_mode").notNull().default("APPROVAL"),
  defaultNewContactTone: text("default_new_contact_tone")
    .notNull()
    .default("friendly and professional"),
  burstWindowSec: integer("burst_window_sec")
    .notNull()
    .default(6),
  maxWaitSec: integer("max_wait_sec")
    .notNull()
    .default(45),
  autoPauseOnOwnerReplyMin: integer("auto_pause_on_owner_reply_min")
    .notNull()
    .default(30),
  urgentKeywords: jsonb("urgent_keywords").$type<string[]>().notNull().default([]),
  uncertaintyThreshold: real("uncertainty_threshold").notNull().default(0.65),
  consentVersion: text("consent_version"),
  consentedAt: timestamp("consented_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
});

export const businessConnections = pgTable(
  "business_connections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id").references(() => owners.id, { onDelete: "cascade" }),
    telegramUserId: bigint("telegram_user_id", { mode: "number" }).notNull(),
    telegramConnectionId: text("telegram_connection_id").notNull().unique(),
    userChatId: bigint("user_chat_id", { mode: "number" }).notNull(),
    status: businessConnectionStatusEnum("status")
      .notNull()
      .default("PENDING_ONBOARDING"),
    isEnabled: boolean("is_enabled").notNull().default(true),
    assistantEnabled: boolean("assistant_enabled").notNull().default(true),
    label: text("label"),
    rightsJson: jsonb("rights_json").$type<BusinessBotRights>().notNull(),
    lastConnectionUpdateId: bigint("last_connection_update_id", {
      mode: "number"
    }).notNull(),
    replayLeaseUntil: timestamp("replay_lease_until", { withTimezone: true }),
    replayLeaseToken: uuid("replay_lease_token"),
    connectedAt: timestamp("connected_at", { withTimezone: true }).notNull(),
    disconnectedAt: timestamp("disconnected_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    unique("business_connections_owner_id_id_uq").on(table.ownerId, table.id),
    index("business_connections_owner_idx").on(table.ownerId),
    index("business_connections_tg_user_idx").on(table.telegramUserId)
  ]
);

export const contacts = pgTable(
  "contacts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    telegramChatId: bigint("telegram_chat_id", { mode: "number" }).notNull(),
    telegramUserId: bigint("telegram_user_id", { mode: "number" }),
    displayName: text("display_name"),
    username: text("username"),
    isPaused: boolean("is_paused").notNull().default(false),
    pausedUntil: timestamp("paused_until", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    unique("contacts_owner_id_id_uq").on(table.ownerId, table.id),
    uniqueIndex("contacts_owner_chat_uidx").on(table.ownerId, table.telegramChatId)
  ]
);

export const messages = pgTable(
  "messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    contactId: uuid("contact_id").notNull(),
    businessConnectionId: uuid("business_connection_id").notNull(),
    telegramMessageId: bigint("telegram_message_id", { mode: "number" }).notNull(),
    senderRole: senderRoleEnum("sender_role").notNull(),
    text: text("text"),
    replyToTelegramMsgId: bigint("reply_to_telegram_msg_id", { mode: "number" }),
    isEdited: boolean("is_edited").notNull().default(false),
    isDeleted: boolean("is_deleted").notNull().default(false),
    rawUpdateId: bigint("raw_update_id", { mode: "number" }).notNull(),
    sentAt: timestamp("sent_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId, table.contactId],
      foreignColumns: [contacts.ownerId, contacts.id],
      name: "messages_owner_contact_fk"
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.ownerId, table.businessConnectionId],
      foreignColumns: [businessConnections.ownerId, businessConnections.id],
      name: "messages_owner_conn_fk"
    }).onDelete("cascade"),
    uniqueIndex("messages_conn_msg_uidx").on(
      table.businessConnectionId,
      table.telegramMessageId
    ),
    index("messages_owner_contact_sent_idx").on(
      table.ownerId,
      table.contactId,
      table.sentAt
    )
  ]
);

export const ownerPersonalityProfiles = pgTable(
  "owner_personality_profiles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    isActive: boolean("is_active").notNull().default(true),
    toneTraitsJson: jsonb("tone_traits_json").$type<Record<string, unknown>>().notNull(),
    boundariesJson: jsonb("boundaries_json").$type<string[]>().notNull(),
    knownFactsJson: jsonb("known_facts_json").$type<string[]>().notNull(),
    styleExamplesJson: jsonb("style_examples_json").$type<string[]>().notNull(),
    sourceSummary: text("source_summary"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    uniqueIndex("owner_profiles_owner_version_uidx").on(
      table.ownerId,
      table.version
    ),
    uniqueIndex("owner_profiles_one_active_uidx")
      .on(table.ownerId)
      .where(sql`${table.isActive} = true`)
  ]
);

export const personalityProposals = pgTable(
  "personality_proposals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    baseVersion: integer("base_version").notNull(),
    proposedDiffJson: jsonb("proposed_diff_json")
      .$type<Record<string, unknown>>()
      .notNull(),
    reason: text("reason").notNull(),
    status: personalityProposalStatusEnum("status").notNull().default("PENDING"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true })
  },
  (table) => [index("personality_proposals_owner_status_idx").on(table.ownerId, table.status)]
);

export const contactProfiles = pgTable(
  "contact_profiles",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    contactId: uuid("contact_id").notNull().unique(),
    relationshipType: text("relationship_type"),
    preferredTone: text("preferred_tone"),
    communicationNotes: text("communication_notes"),
    factsJson: jsonb("facts_json").$type<string[]>().notNull().default([]),
    confidenceScore: real("confidence_score").notNull().default(0.5),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId, table.contactId],
      foreignColumns: [contacts.ownerId, contacts.id],
      name: "contact_profiles_owner_contact_fk"
    }).onDelete("cascade"),
    index("contact_profiles_owner_idx").on(table.ownerId)
  ]
);

export const conversationBursts = pgTable(
  "conversation_bursts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    businessConnectionId: uuid("business_connection_id").notNull(),
    contactId: uuid("contact_id").notNull(),
    status: burstStatusEnum("status").notNull().default("IDLE"),
    generation: integer("generation").notNull().default(1),
    isUrgent: boolean("is_urgent").notNull().default(false),
    burstStartedAt: timestamp("burst_started_at", { withTimezone: true }),
    scheduledReplyAt: timestamp("scheduled_reply_at", { withTimezone: true }),
    maxWaitAt: timestamp("max_wait_at", { withTimezone: true }),
    processingLeaseUntil: timestamp("processing_lease_until", {
      withTimezone: true
    }),
    processingLeaseToken: uuid("processing_lease_token"),
    lastMessageId: uuid("last_message_id"),
    attemptCount: integer("attempt_count").notNull().default(0),
    lastFailureCode: text("last_failure_code"),
    lastFailureReason: text("last_failure_reason"),
    lastFailureAt: timestamp("last_failure_at", { withTimezone: true }),
    failedAt: timestamp("failed_at", { withTimezone: true }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId, table.contactId],
      foreignColumns: [contacts.ownerId, contacts.id],
      name: "conversation_bursts_owner_contact_fk"
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.ownerId, table.businessConnectionId],
      foreignColumns: [businessConnections.ownerId, businessConnections.id],
      name: "conversation_bursts_owner_conn_fk"
    }).onDelete("cascade"),
    uniqueIndex("conversation_bursts_owner_conn_contact_uidx").on(
      table.ownerId,
      table.businessConnectionId,
      table.contactId
    ),
    index("conversation_bursts_recovery_idx").on(
      table.status,
      table.scheduledReplyAt
    ),
    index("conversation_bursts_processing_lease_idx").on(
      table.status,
      table.processingLeaseUntil
    ),
    index("conversation_bursts_owner_conn_idx").on(
      table.ownerId,
      table.businessConnectionId
    ),
    index("conversation_bursts_failed_idx").on(table.status, table.failedAt)
  ]
);

export const burstMessages = pgTable(
  "burst_messages",
  {
    burstId: uuid("burst_id")
      .notNull()
      .references(() => conversationBursts.id, { onDelete: "cascade" }),
    generation: integer("generation").notNull(),
    messageId: uuid("message_id")
      .notNull()
      .references(() => messages.id, { onDelete: "cascade" }),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    businessConnectionId: uuid("business_connection_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    primaryKey({
      columns: [table.burstId, table.generation, table.messageId],
      name: "burst_messages_pk"
    }),
    foreignKey({
      columns: [table.ownerId, table.businessConnectionId],
      foreignColumns: [businessConnections.ownerId, businessConnections.id],
      name: "burst_messages_owner_conn_fk"
    }).onDelete("cascade"),
    index("burst_messages_burst_gen_idx").on(table.burstId, table.generation)
  ]
);

export const replyDrafts = pgTable(
  "reply_drafts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    contactId: uuid("contact_id").notNull(),
    businessConnectionId: uuid("business_connection_id").notNull(),
    triggerMessageIds: jsonb("trigger_message_ids").$type<string[]>().notNull(),
    analysisJson: jsonb("analysis_json").$type<Record<string, unknown>>().notNull(),
    planJson: jsonb("plan_json").$type<Record<string, unknown>>().notNull(),
    draftText: text("draft_text").notNull(),
    evalResultJson: jsonb("eval_result_json").$type<Record<string, unknown>>().notNull(),
    originMode: replyModeEnum("origin_mode").notNull().default("APPROVAL"),
    status: replyDraftStatusEnum("status").notNull().default("DRAFT_CREATED"),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    leaseToken: uuid("lease_token"),
    lastError: text("last_error"),
    staleReason: text("stale_reason"),
    deliveryStartedAt: timestamp("delivery_started_at", { withTimezone: true }),
    replyToTelegramMsgId: bigint("reply_to_telegram_msg_id", { mode: "number" }),
    sentTelegramMessageId: bigint("sent_telegram_message_id", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId, table.contactId],
      foreignColumns: [contacts.ownerId, contacts.id],
      name: "reply_drafts_owner_contact_fk"
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.ownerId, table.businessConnectionId],
      foreignColumns: [businessConnections.ownerId, businessConnections.id],
      name: "reply_drafts_owner_conn_fk"
    }).onDelete("cascade"),
    index("reply_drafts_owner_contact_status_idx").on(
      table.ownerId,
      table.contactId,
      table.status
    ),
    index("reply_drafts_retry_idx").on(
      table.status,
      table.nextRetryAt,
      table.leaseUntil
    )
  ]
);

export const outboxEvents = pgTable(
  "outbox_events",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id").references(() => owners.id, { onDelete: "cascade" }),
    contactId: uuid("contact_id"),
    businessConnectionId: uuid("business_connection_id").references(
      () => businessConnections.id,
      { onDelete: "no action" }
    ),
    replyDraftId: uuid("reply_draft_id").references(() => replyDrafts.id, {
      onDelete: "cascade"
    }),
    eventType: outboxEventTypeEnum("event_type").notNull(),
    payloadJson: jsonb("payload_json").$type<Record<string, unknown>>().notNull(),
    status: outboxStatusEnum("status").notNull().default("PENDING"),
    attempts: integer("attempts").notNull().default(0),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    leaseToken: uuid("lease_token"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true })
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId, table.contactId],
      foreignColumns: [contacts.ownerId, contacts.id],
      name: "outbox_events_owner_contact_fk"
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.ownerId, table.businessConnectionId],
      foreignColumns: [businessConnections.ownerId, businessConnections.id],
      name: "outbox_events_owner_conn_fk"
    }).onDelete("no action"),
    check(
      "outbox_events_event_refs_check",
      sql`(
        (${table.eventType} IN ('CONTACT_MSG', 'OWNER_MANUAL') AND ${table.ownerId} IS NOT NULL AND ${table.contactId} IS NOT NULL AND ${table.businessConnectionId} IS NOT NULL AND ${table.replyDraftId} IS NULL)
        OR
        (${table.eventType} = 'CONNECTION_CHANGED' AND ${table.businessConnectionId} IS NOT NULL AND ${table.contactId} IS NULL AND ${table.replyDraftId} IS NULL)
        OR
        (${table.eventType} = 'SEND_DRAFT' AND ${table.ownerId} IS NOT NULL AND ${table.contactId} IS NOT NULL AND ${table.businessConnectionId} IS NOT NULL AND ${table.replyDraftId} IS NOT NULL)
      )`
    ),
    index("outbox_events_status_created_idx").on(table.status, table.createdAt),
    index("outbox_events_dispatch_idx").on(
      table.status,
      table.nextRetryAt,
      table.leaseUntil
    ),
    index("outbox_events_waiting_retry_idx").on(table.status, table.nextRetryAt),
    uniqueIndex("outbox_events_reply_draft_uidx")
      .on(table.replyDraftId)
      .where(sql`${table.replyDraftId} IS NOT NULL`)
  ]
);

export const processedUpdates = pgTable(
  "processed_updates",
  {
    botType: botTypeEnum("bot_type").notNull(),
    telegramUpdateId: bigint("telegram_update_id", { mode: "number" }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    primaryKey({ columns: [table.botType, table.telegramUpdateId] })
  ]
);

export const auditLogs = pgTable(
  "audit_logs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    actor: text("actor").notNull(),
    action: text("action").notNull(),
    metadataJson: jsonb("metadata_json").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [index("audit_logs_owner_created_idx").on(table.ownerId, table.createdAt)]
);

export const pendingBusinessMessages = pgTable(
  "pending_business_messages",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    telegramConnectionId: text("telegram_connection_id").notNull(),
    telegramUserId: bigint("telegram_user_id", { mode: "number" }).notNull(),
    telegramChatId: bigint("telegram_chat_id", { mode: "number" }).notNull(),
    telegramMessageId: bigint("telegram_message_id", { mode: "number" }),
    updateType: pendingUpdateTypeEnum("update_type").notNull(),
    rawUpdateId: bigint("raw_update_id", { mode: "number" }).notNull(),
    payloadJson: jsonb("payload_json").$type<Record<string, unknown>>().notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull().defaultNow(),
    replayedAt: timestamp("replayed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull()
  },
  (table) => [
    uniqueIndex("pending_biz_msgs_conn_update_uidx").on(
      table.telegramConnectionId,
      table.rawUpdateId
    ),
    index("pending_biz_msgs_replay_idx").on(
      table.telegramConnectionId,
      table.replayedAt,
      table.rawUpdateId
    ),
    index("pending_biz_msgs_expires_idx").on(table.expiresAt)
  ]
);

export const pendingMessageMutations = pgTable(
  "pending_message_mutations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    businessConnectionId: uuid("business_connection_id")
      .notNull()
      .references(() => businessConnections.id, { onDelete: "cascade" }),
    telegramMessageId: bigint("telegram_message_id", { mode: "number" }).notNull(),
    mutationType: mutationTypeEnum("mutation_type").notNull(),
    newText: text("new_text"),
    rawUpdateId: bigint("raw_update_id", { mode: "number" }).notNull(),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull()
  },
  (table) => [
    uniqueIndex("pending_msg_mutations_uidx").on(
      table.businessConnectionId,
      table.telegramMessageId,
      table.rawUpdateId
    ),
    index("pending_msg_mutations_lookup_idx").on(
      table.businessConnectionId,
      table.telegramMessageId,
      table.appliedAt
    ),
    index("pending_msg_mutations_expires_idx").on(table.expiresAt)
  ]
);

export const connectionConversations = pgTable(
  "connection_conversations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    businessConnectionId: uuid("business_connection_id").notNull(),
    contactId: uuid("contact_id").notNull(),
    lastIncomingCustomerMsgAt: timestamp("last_incoming_customer_msg_at", {
      withTimezone: true
    }),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId, table.contactId],
      foreignColumns: [contacts.ownerId, contacts.id],
      name: "conn_conversations_owner_contact_fk"
    }).onDelete("cascade"),
    foreignKey({
      columns: [table.ownerId, table.businessConnectionId],
      foreignColumns: [businessConnections.ownerId, businessConnections.id],
      name: "conn_conversations_owner_conn_fk"
    }).onDelete("cascade"),
    uniqueIndex("conn_conversations_uidx").on(
      table.ownerId,
      table.businessConnectionId,
      table.contactId
    ),
    index("conn_conversations_window_idx").on(
      table.ownerId,
      table.businessConnectionId,
      table.lastIncomingCustomerMsgAt
    )
  ]
);

export const configNotifications = pgTable(
  "config_notifications",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    chatId: bigint("chat_id", { mode: "number" }).notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    kind: configNotificationKindEnum("kind").notNull(),
    targetTelegramMessageId: bigint("target_telegram_message_id", {
      mode: "number"
    }),
    payloadJson: jsonb("payload_json").$type<Record<string, unknown>>().notNull(),
    status: configNotificationStatusEnum("status").notNull().default("PENDING"),
    attempts: integer("attempts").notNull().default(0),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    leaseToken: uuid("lease_token"),
    sentTelegramMessageId: bigint("sent_telegram_message_id", { mode: "number" }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp("sent_at", { withTimezone: true })
  },
  (table) => [
    uniqueIndex("config_notifications_idempotency_uidx").on(table.idempotencyKey),
    index("config_notifications_dispatch_idx").on(
      table.status,
      table.nextRetryAt,
      table.leaseUntil
    ),
    index("config_notifications_owner_status_idx").on(table.ownerId, table.status)
  ]
);

export const deletionReceipts = pgTable(
  "deletion_receipts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    configChatId: bigint("config_chat_id", { mode: "number" }).notNull(),
    status: configNotificationStatusEnum("status").notNull().default("PENDING"),
    attempts: integer("attempts").notNull().default(0),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    leaseToken: uuid("lease_token"),
    sentTelegramMessageId: bigint("sent_telegram_message_id", { mode: "number" }),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull()
  },
  (table) => [
    index("deletion_receipts_dispatch_idx").on(
      table.status,
      table.nextRetryAt,
      table.leaseUntil
    ),
    index("deletion_receipts_expires_idx").on(table.expiresAt)
  ]
);

export const deletedAccounts = pgTable("deleted_accounts", {
  telegramUserId: bigint("telegram_user_id", { mode: "number" }).primaryKey(),
  deletedAt: timestamp("deleted_at", { withTimezone: true }).notNull().defaultNow()
});

export const deletedConnections = pgTable("deleted_connections", {
  telegramConnectionId: text("telegram_connection_id").primaryKey(),
  lastSeenUpdateId: bigint("last_seen_update_id", { mode: "number" })
    .notNull()
    .default(0),
  deletedAt: timestamp("deleted_at", { withTimezone: true }).notNull().defaultNow()
});

export const pendingConnectionReactivations = pgTable(
  "pending_connection_reactivations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    telegramConnectionId: text("telegram_connection_id").notNull().unique(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    telegramUserId: bigint("telegram_user_id", { mode: "number" }).notNull(),
    userChatId: bigint("user_chat_id", { mode: "number" }).notNull(),
    rightsJson: jsonb("rights_json").$type<BusinessBotRights>().notNull(),
    lastUpdateId: bigint("last_update_id", { mode: "number" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull()
  },
  (table) => [
    index("pending_conn_reactivations_expires_idx").on(table.expiresAt),
    index("pending_conn_reactivations_owner_idx").on(table.ownerId)
  ]
);

export const learningJobs = pgTable(
  "learning_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    contactId: uuid("contact_id"),
    scope: learningJobScopeEnum("scope").notNull(),
    status: learningJobStatusEnum("status").notNull().default("PENDING"),
    attempts: integer("attempts").notNull().default(0),
    nextRunAt: timestamp("next_run_at", { withTimezone: true }).notNull().defaultNow(),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    leaseToken: uuid("lease_token"),
    lastError: text("last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId, table.contactId],
      foreignColumns: [contacts.ownerId, contacts.id],
      name: "learning_jobs_owner_contact_fk"
    }).onDelete("cascade"),
    uniqueIndex("learning_jobs_global_active_uidx")
      .on(table.ownerId, table.scope)
      .where(
        sql`${table.contactId} IS NULL AND ${table.status} IN ('PENDING', 'RUNNING')`
      ),
    uniqueIndex("learning_jobs_contact_active_uidx")
      .on(table.ownerId, table.contactId, table.scope)
      .where(
        sql`${table.contactId} IS NOT NULL AND ${table.status} IN ('PENDING', 'RUNNING')`
      ),
    index("learning_jobs_claim_idx").on(table.status, table.nextRunAt, table.leaseUntil)
  ]
);

export const learningSignals = pgTable(
  "learning_signals",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    contactId: uuid("contact_id"),
    scope: learningJobScopeEnum("scope").notNull(),
    signalType: learningSignalTypeEnum("signal_type").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    payloadJson: jsonb("payload_json").$type<Record<string, unknown>>().notNull(),
    processedAt: timestamp("processed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId, table.contactId],
      foreignColumns: [contacts.ownerId, contacts.id],
      name: "learning_signals_owner_contact_fk"
    }).onDelete("cascade"),
    uniqueIndex("learning_signals_idempotency_uidx").on(table.idempotencyKey),
    index("learning_signals_unprocessed_idx").on(
      table.ownerId,
      table.scope,
      table.processedAt,
      table.createdAt
    ),
    index("learning_signals_contact_unprocessed_idx").on(
      table.ownerId,
      table.contactId,
      table.scope,
      table.processedAt,
      table.createdAt
    )
  ]
);

export const conversationBriefs = pgTable(
  "conversation_briefs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    businessConnectionId: uuid("business_connection_id").references(
      () => businessConnections.id,
      { onDelete: "cascade" }
    ),
    contactId: uuid("contact_id"),
    goal: text("goal").notNull(),
    desiredStyle: text("desired_style").notNull(),
    backgroundContext: text("background_context").notNull(),
    boundaries: text("boundaries").notNull(),
    status: briefStatusEnum("status").notNull().default("ARMED"),
    claimedByMessageId: uuid("claimed_by_message_id").references(
      () => messages.id,
      { onDelete: "set null" }
    ),
    claimedAt: timestamp("claimed_at", { withTimezone: true }),
    confirmationExpiresAt: timestamp("confirmation_expires_at", {
      withTimezone: true
    }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    cancelledAt: timestamp("cancelled_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId, table.contactId],
      foreignColumns: [contacts.ownerId, contacts.id],
      name: "conversation_briefs_owner_contact_fk"
    }).onDelete("cascade"),
    check(
      "conversation_briefs_active_refs_check",
      sql`(
        (${table.status} IN ('PENDING_CONFIRMATION', 'ACTIVE') AND ${table.businessConnectionId} IS NOT NULL AND ${table.contactId} IS NOT NULL)
        OR
        (${table.status} NOT IN ('PENDING_CONFIRMATION', 'ACTIVE'))
      )`
    ),
    uniqueIndex("conversation_briefs_one_armed_per_owner_uidx")
      .on(table.ownerId)
      .where(sql`${table.status} IN ('ARMED', 'PENDING_CONFIRMATION')`),
    uniqueIndex("conversation_briefs_one_active_per_conv_uidx")
      .on(table.ownerId, table.businessConnectionId, table.contactId)
      .where(sql`${table.status} = 'ACTIVE'`),
    index("conversation_briefs_owner_status_idx").on(
      table.ownerId,
      table.status,
      table.expiresAt
    )
  ]
);

export const aiInferenceAttempts = pgTable(
  "ai_inference_attempts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => owners.id, { onDelete: "cascade" }),
    contactId: uuid("contact_id").notNull(),
    burstId: uuid("burst_id").notNull(),
    burstGeneration: integer("burst_generation").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow()
  },
  (table) => [
    foreignKey({
      columns: [table.ownerId, table.contactId],
      foreignColumns: [contacts.ownerId, contacts.id],
      name: "ai_inference_attempts_owner_contact_fk"
    }).onDelete("cascade"),
    index("ai_inference_attempts_owner_created_idx").on(
      table.ownerId,
      table.createdAt
    ),
    index("ai_inference_attempts_contact_created_idx").on(
      table.ownerId,
      table.contactId,
      table.createdAt
    )
  ]
);
