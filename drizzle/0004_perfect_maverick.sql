CREATE TYPE "public"."config_notification_kind" AS ENUM('SEND_MESSAGE', 'EDIT_MESSAGE');--> statement-breakpoint
CREATE TYPE "public"."config_notification_status" AS ENUM('PENDING', 'SENDING', 'SENT', 'FAILED_RETRYABLE', 'FAILED_PERMANENT', 'DELIVERY_UNKNOWN');--> statement-breakpoint
CREATE TYPE "public"."onboarding_step" AS ENUM('CONSENT_PENDING', 'TONE_SETUP', 'COMPLETED');--> statement-breakpoint
ALTER TYPE "public"."business_connection_status" ADD VALUE 'INSUFFICIENT_PERMISSIONS' BEFORE 'ACTIVE';--> statement-breakpoint
ALTER TYPE "public"."outbox_status" ADD VALUE 'WAITING_RETRY' BEFORE 'DELIVERED';--> statement-breakpoint
ALTER TYPE "public"."outbox_status" ADD VALUE 'CANCELLED' BEFORE 'FAILED_PERMANENT';--> statement-breakpoint
CREATE TABLE "config_notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"chat_id" bigint NOT NULL,
	"idempotency_key" text NOT NULL,
	"kind" "config_notification_kind" NOT NULL,
	"target_telegram_message_id" bigint,
	"payload_json" jsonb NOT NULL,
	"status" "config_notification_status" DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_retry_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"lease_token" uuid,
	"sent_telegram_message_id" bigint,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "connection_conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"business_connection_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"last_incoming_customer_msg_at" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deleted_accounts" (
	"telegram_user_id" bigint PRIMARY KEY NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deleted_connections" (
	"telegram_connection_id" text PRIMARY KEY NOT NULL,
	"last_seen_update_id" bigint DEFAULT 0 NOT NULL,
	"deleted_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "deletion_receipts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"config_chat_id" bigint NOT NULL,
	"status" "config_notification_status" DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_retry_at" timestamp with time zone,
	"lease_until" timestamp with time zone,
	"lease_token" uuid,
	"sent_telegram_message_id" bigint,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pending_connection_reactivations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"telegram_connection_id" text NOT NULL,
	"owner_id" uuid NOT NULL,
	"telegram_user_id" bigint NOT NULL,
	"user_chat_id" bigint NOT NULL,
	"rights_json" jsonb NOT NULL,
	"last_update_id" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "pending_connection_reactivations_telegram_connection_id_unique" UNIQUE("telegram_connection_id")
);
--> statement-breakpoint
ALTER TABLE "business_connections" ADD COLUMN "assistant_enabled" boolean DEFAULT true NOT NULL;--> statement-breakpoint
ALTER TABLE "business_connections" ADD COLUMN "label" text;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "reply_draft_id" uuid;--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "onboarding_step" "onboarding_step" DEFAULT 'CONSENT_PENDING' NOT NULL;--> statement-breakpoint
UPDATE "owners" SET "onboarding_step" = 'COMPLETED' WHERE "status" IN ('ACTIVE', 'PAUSED');--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "interaction_state_json" jsonb;--> statement-breakpoint
ALTER TABLE "reply_drafts" ADD COLUMN "next_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "reply_drafts" ADD COLUMN "lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "reply_drafts" ADD COLUMN "lease_token" uuid;--> statement-breakpoint
ALTER TABLE "config_notifications" ADD CONSTRAINT "config_notifications_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_conversations" ADD CONSTRAINT "connection_conversations_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_conversations" ADD CONSTRAINT "conn_conversations_owner_contact_fk" FOREIGN KEY ("owner_id","contact_id") REFERENCES "public"."contacts"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "connection_conversations" ADD CONSTRAINT "conn_conversations_owner_conn_fk" FOREIGN KEY ("owner_id","business_connection_id") REFERENCES "public"."business_connections"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "pending_connection_reactivations" ADD CONSTRAINT "pending_connection_reactivations_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "config_notifications_idempotency_uidx" ON "config_notifications" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "config_notifications_dispatch_idx" ON "config_notifications" USING btree ("status","next_retry_at","lease_until");--> statement-breakpoint
CREATE INDEX "config_notifications_owner_status_idx" ON "config_notifications" USING btree ("owner_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "conn_conversations_uidx" ON "connection_conversations" USING btree ("owner_id","business_connection_id","contact_id");--> statement-breakpoint
CREATE INDEX "conn_conversations_window_idx" ON "connection_conversations" USING btree ("owner_id","business_connection_id","last_incoming_customer_msg_at");--> statement-breakpoint
CREATE INDEX "deletion_receipts_dispatch_idx" ON "deletion_receipts" USING btree ("status","next_retry_at","lease_until");--> statement-breakpoint
CREATE INDEX "deletion_receipts_expires_idx" ON "deletion_receipts" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "pending_conn_reactivations_expires_idx" ON "pending_connection_reactivations" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "pending_conn_reactivations_owner_idx" ON "pending_connection_reactivations" USING btree ("owner_id");--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_reply_draft_id_reply_drafts_id_fk" FOREIGN KEY ("reply_draft_id") REFERENCES "public"."reply_drafts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "outbox_events_waiting_retry_idx" ON "outbox_events" USING btree ("status","next_retry_at");--> statement-breakpoint
CREATE INDEX "reply_drafts_retry_idx" ON "reply_drafts" USING btree ("status","next_retry_at","lease_until");