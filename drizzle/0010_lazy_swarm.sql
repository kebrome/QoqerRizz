CREATE TYPE "public"."brief_status" AS ENUM('ARMED', 'PENDING_CONFIRMATION', 'ACTIVE', 'CANCELLED', 'EXPIRED');--> statement-breakpoint
CREATE TABLE "conversation_briefs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"business_connection_id" uuid,
	"contact_id" uuid,
	"goal" text NOT NULL,
	"desired_style" text NOT NULL,
	"background_context" text NOT NULL,
	"boundaries" text NOT NULL,
	"status" "brief_status" DEFAULT 'ARMED' NOT NULL,
	"claimed_by_message_id" uuid,
	"claimed_at" timestamp with time zone,
	"confirmation_expires_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"cancelled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_briefs_active_refs_check" CHECK ((
        ("conversation_briefs"."status" IN ('PENDING_CONFIRMATION', 'ACTIVE') AND "conversation_briefs"."business_connection_id" IS NOT NULL AND "conversation_briefs"."contact_id" IS NOT NULL)
        OR
        ("conversation_briefs"."status" NOT IN ('PENDING_CONFIRMATION', 'ACTIVE'))
      ))
);
--> statement-breakpoint
ALTER TABLE "owners" ALTER COLUMN "burst_window_sec" SET DEFAULT 6;--> statement-breakpoint
ALTER TABLE "conversation_briefs" ADD CONSTRAINT "conversation_briefs_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_briefs" ADD CONSTRAINT "conversation_briefs_business_connection_id_business_connections_id_fk" FOREIGN KEY ("business_connection_id") REFERENCES "public"."business_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_briefs" ADD CONSTRAINT "conversation_briefs_claimed_by_message_id_messages_id_fk" FOREIGN KEY ("claimed_by_message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_briefs" ADD CONSTRAINT "conversation_briefs_owner_contact_fk" FOREIGN KEY ("owner_id","contact_id") REFERENCES "public"."contacts"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_briefs_one_armed_per_owner_uidx" ON "conversation_briefs" USING btree ("owner_id") WHERE "conversation_briefs"."status" IN ('ARMED', 'PENDING_CONFIRMATION');--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_briefs_one_active_per_conv_uidx" ON "conversation_briefs" USING btree ("owner_id","business_connection_id","contact_id") WHERE "conversation_briefs"."status" = 'ACTIVE';--> statement-breakpoint
CREATE INDEX "conversation_briefs_owner_status_idx" ON "conversation_briefs" USING btree ("owner_id","status","expires_at");