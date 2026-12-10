CREATE TYPE "public"."mutation_type" AS ENUM('EDIT', 'DELETE');--> statement-breakpoint
CREATE TYPE "public"."pending_update_type" AS ENUM('MESSAGE', 'EDIT', 'DELETE');--> statement-breakpoint
CREATE TABLE "pending_business_messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"telegram_connection_id" text NOT NULL,
	"telegram_user_id" bigint NOT NULL,
	"telegram_chat_id" bigint NOT NULL,
	"telegram_message_id" bigint,
	"update_type" "pending_update_type" NOT NULL,
	"raw_update_id" bigint NOT NULL,
	"payload_json" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL,
	"replayed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "pending_message_mutations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"business_connection_id" uuid NOT NULL,
	"telegram_message_id" bigint NOT NULL,
	"mutation_type" "mutation_type" NOT NULL,
	"new_text" text,
	"raw_update_id" bigint NOT NULL,
	"applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "business_connections" ADD COLUMN "last_connection_update_id" bigint;--> statement-breakpoint
UPDATE "business_connections" SET "last_connection_update_id" = 0 WHERE "last_connection_update_id" IS NULL;--> statement-breakpoint
ALTER TABLE "business_connections" ALTER COLUMN "last_connection_update_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "business_connections" ADD COLUMN "replay_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "business_connections" ADD COLUMN "replay_lease_token" uuid;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "lease_token" uuid;--> statement-breakpoint
ALTER TABLE "reply_drafts" ADD COLUMN "reply_to_telegram_msg_id" bigint;--> statement-breakpoint
ALTER TABLE "pending_message_mutations" ADD CONSTRAINT "pending_message_mutations_business_connection_id_business_connections_id_fk" FOREIGN KEY ("business_connection_id") REFERENCES "public"."business_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "pending_biz_msgs_conn_update_uidx" ON "pending_business_messages" USING btree ("telegram_connection_id","raw_update_id");--> statement-breakpoint
CREATE INDEX "pending_biz_msgs_replay_idx" ON "pending_business_messages" USING btree ("telegram_connection_id","replayed_at","raw_update_id");--> statement-breakpoint
CREATE INDEX "pending_biz_msgs_expires_idx" ON "pending_business_messages" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "pending_msg_mutations_uidx" ON "pending_message_mutations" USING btree ("business_connection_id","telegram_message_id","raw_update_id");--> statement-breakpoint
CREATE INDEX "pending_msg_mutations_lookup_idx" ON "pending_message_mutations" USING btree ("business_connection_id","telegram_message_id","applied_at");--> statement-breakpoint
CREATE INDEX "pending_msg_mutations_expires_idx" ON "pending_message_mutations" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "outbox_events_dispatch_idx" ON "outbox_events" USING btree ("status","next_retry_at","lease_until");