CREATE TYPE "public"."bot_type" AS ENUM('CONFIG', 'BUSINESS');--> statement-breakpoint
CREATE TYPE "public"."burst_status" AS ENUM('IDLE', 'PENDING_BURST', 'PROCESSING', 'CANCELLED_BY_OWNER');--> statement-breakpoint
CREATE TYPE "public"."business_connection_status" AS ENUM('PENDING_ONBOARDING', 'ACTIVE', 'DISABLED', 'DISCONNECTED');--> statement-breakpoint
CREATE TYPE "public"."outbox_event_type" AS ENUM('CONTACT_MSG', 'OWNER_MANUAL', 'CONNECTION_CHANGED');--> statement-breakpoint
CREATE TYPE "public"."outbox_status" AS ENUM('PENDING', 'DELIVERED', 'FAILED_PERMANENT');--> statement-breakpoint
CREATE TYPE "public"."owner_status" AS ENUM('ONBOARDING', 'ACTIVE', 'PAUSED', 'DELETED');--> statement-breakpoint
CREATE TYPE "public"."personality_proposal_status" AS ENUM('PENDING', 'APPROVED', 'REJECTED');--> statement-breakpoint
CREATE TYPE "public"."reply_draft_status" AS ENUM('DRAFT_CREATED', 'PENDING_APPROVAL', 'READY_TO_SEND', 'SENDING', 'SENT', 'FAILED_RETRYABLE', 'FAILED_PERMANENT', 'DELIVERY_UNKNOWN', 'REJECTED', 'CANCELLED_STALE');--> statement-breakpoint
CREATE TYPE "public"."reply_mode" AS ENUM('AUTO', 'APPROVAL');--> statement-breakpoint
CREATE TYPE "public"."sender_role" AS ENUM('CONTACT', 'OWNER_MANUAL', 'BOT_AUTO', 'AMBIGUOUS');--> statement-breakpoint
CREATE TABLE "audit_logs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"actor" text NOT NULL,
	"action" text NOT NULL,
	"metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "business_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid,
	"telegram_user_id" bigint NOT NULL,
	"telegram_connection_id" text NOT NULL,
	"user_chat_id" bigint NOT NULL,
	"status" "business_connection_status" DEFAULT 'PENDING_ONBOARDING' NOT NULL,
	"is_enabled" boolean DEFAULT true NOT NULL,
	"rights_json" jsonb NOT NULL,
	"connected_at" timestamp with time zone NOT NULL,
	"disconnected_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "business_connections_telegram_connection_id_unique" UNIQUE("telegram_connection_id")
);
--> statement-breakpoint
CREATE TABLE "contact_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"relationship_type" text,
	"preferred_tone" text,
	"communication_notes" text,
	"facts_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"confidence_score" real DEFAULT 0.5 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "contact_profiles_contact_id_unique" UNIQUE("contact_id")
);
--> statement-breakpoint
CREATE TABLE "contacts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"telegram_chat_id" bigint NOT NULL,
	"telegram_user_id" bigint,
	"display_name" text,
	"username" text,
	"is_paused" boolean DEFAULT false NOT NULL,
	"paused_until" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "conversation_bursts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"status" "burst_status" DEFAULT 'IDLE' NOT NULL,
	"burst_started_at" timestamp with time zone,
	"scheduled_reply_at" timestamp with time zone,
	"max_wait_at" timestamp with time zone,
	"last_message_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"business_connection_id" uuid NOT NULL,
	"telegram_message_id" bigint NOT NULL,
	"sender_role" "sender_role" NOT NULL,
	"text" text,
	"reply_to_telegram_msg_id" bigint,
	"is_edited" boolean DEFAULT false NOT NULL,
	"is_deleted" boolean DEFAULT false NOT NULL,
	"raw_update_id" bigint NOT NULL,
	"sent_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "outbox_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"event_type" "outbox_event_type" NOT NULL,
	"payload_json" jsonb NOT NULL,
	"status" "outbox_status" DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_retry_at" timestamp with time zone,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"delivered_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "owner_personality_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"tone_traits_json" jsonb NOT NULL,
	"boundaries_json" jsonb NOT NULL,
	"known_facts_json" jsonb NOT NULL,
	"style_examples_json" jsonb NOT NULL,
	"source_summary" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "owners" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"telegram_user_id" bigint NOT NULL,
	"username" text,
	"display_name" text,
	"config_chat_id" bigint,
	"status" "owner_status" DEFAULT 'ONBOARDING' NOT NULL,
	"reply_mode" "reply_mode" DEFAULT 'APPROVAL' NOT NULL,
	"default_new_contact_tone" text DEFAULT 'friendly and professional' NOT NULL,
	"burst_window_sec" integer DEFAULT 12 NOT NULL,
	"max_wait_sec" integer DEFAULT 45 NOT NULL,
	"auto_pause_on_owner_reply_min" integer DEFAULT 30 NOT NULL,
	"urgent_keywords" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"consent_version" text,
	"consented_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "owners_telegram_user_id_unique" UNIQUE("telegram_user_id")
);
--> statement-breakpoint
CREATE TABLE "personality_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"base_version" integer NOT NULL,
	"proposed_diff_json" jsonb NOT NULL,
	"reason" text NOT NULL,
	"status" "personality_proposal_status" DEFAULT 'PENDING' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "processed_updates" (
	"bot_type" "bot_type" NOT NULL,
	"telegram_update_id" bigint NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "processed_updates_bot_type_telegram_update_id_pk" PRIMARY KEY("bot_type","telegram_update_id")
);
--> statement-breakpoint
CREATE TABLE "reply_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"business_connection_id" uuid NOT NULL,
	"trigger_message_ids" jsonb NOT NULL,
	"analysis_json" jsonb NOT NULL,
	"plan_json" jsonb NOT NULL,
	"draft_text" text NOT NULL,
	"eval_result_json" jsonb NOT NULL,
	"status" "reply_draft_status" DEFAULT 'DRAFT_CREATED' NOT NULL,
	"attempt_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"stale_reason" text,
	"delivery_started_at" timestamp with time zone,
	"sent_telegram_message_id" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "business_connections" ADD CONSTRAINT "business_connections_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_profiles" ADD CONSTRAINT "contact_profiles_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contact_profiles" ADD CONSTRAINT "contact_profiles_contact_id_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_bursts" ADD CONSTRAINT "conversation_bursts_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_bursts" ADD CONSTRAINT "conversation_bursts_contact_id_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_contact_id_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_business_connection_id_business_connections_id_fk" FOREIGN KEY ("business_connection_id") REFERENCES "public"."business_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_contact_id_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "owner_personality_profiles" ADD CONSTRAINT "owner_personality_profiles_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "personality_proposals" ADD CONSTRAINT "personality_proposals_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_drafts" ADD CONSTRAINT "reply_drafts_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_drafts" ADD CONSTRAINT "reply_drafts_contact_id_contacts_id_fk" FOREIGN KEY ("contact_id") REFERENCES "public"."contacts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_drafts" ADD CONSTRAINT "reply_drafts_business_connection_id_business_connections_id_fk" FOREIGN KEY ("business_connection_id") REFERENCES "public"."business_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_logs_owner_created_idx" ON "audit_logs" USING btree ("owner_id","created_at");--> statement-breakpoint
CREATE INDEX "business_connections_owner_idx" ON "business_connections" USING btree ("owner_id");--> statement-breakpoint
CREATE INDEX "business_connections_tg_user_idx" ON "business_connections" USING btree ("telegram_user_id");--> statement-breakpoint
CREATE INDEX "contact_profiles_owner_idx" ON "contact_profiles" USING btree ("owner_id");--> statement-breakpoint
CREATE UNIQUE INDEX "contacts_owner_chat_uidx" ON "contacts" USING btree ("owner_id","telegram_chat_id");--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_bursts_owner_contact_uidx" ON "conversation_bursts" USING btree ("owner_id","contact_id");--> statement-breakpoint
CREATE INDEX "conversation_bursts_recovery_idx" ON "conversation_bursts" USING btree ("status","scheduled_reply_at");--> statement-breakpoint
CREATE UNIQUE INDEX "messages_conn_msg_uidx" ON "messages" USING btree ("business_connection_id","telegram_message_id");--> statement-breakpoint
CREATE INDEX "messages_owner_contact_sent_idx" ON "messages" USING btree ("owner_id","contact_id","sent_at");--> statement-breakpoint
CREATE INDEX "outbox_events_status_created_idx" ON "outbox_events" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "owner_profiles_owner_version_uidx" ON "owner_personality_profiles" USING btree ("owner_id","version");--> statement-breakpoint
CREATE INDEX "personality_proposals_owner_status_idx" ON "personality_proposals" USING btree ("owner_id","status");--> statement-breakpoint
CREATE INDEX "reply_drafts_owner_contact_status_idx" ON "reply_drafts" USING btree ("owner_id","contact_id","status");