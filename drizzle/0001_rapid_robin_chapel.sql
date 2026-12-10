ALTER TABLE "contact_profiles" DROP CONSTRAINT "contact_profiles_contact_id_contacts_id_fk";
--> statement-breakpoint
ALTER TABLE "conversation_bursts" DROP CONSTRAINT "conversation_bursts_contact_id_contacts_id_fk";
--> statement-breakpoint
ALTER TABLE "messages" DROP CONSTRAINT "messages_contact_id_contacts_id_fk";
--> statement-breakpoint
ALTER TABLE "messages" DROP CONSTRAINT "messages_business_connection_id_business_connections_id_fk";
--> statement-breakpoint
ALTER TABLE "outbox_events" DROP CONSTRAINT "outbox_events_contact_id_contacts_id_fk";
--> statement-breakpoint
ALTER TABLE "reply_drafts" DROP CONSTRAINT "reply_drafts_contact_id_contacts_id_fk";
--> statement-breakpoint
ALTER TABLE "reply_drafts" DROP CONSTRAINT "reply_drafts_business_connection_id_business_connections_id_fk";
--> statement-breakpoint
ALTER TABLE "outbox_events" ALTER COLUMN "owner_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "outbox_events" ALTER COLUMN "contact_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "conversation_bursts" ADD COLUMN "generation" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD COLUMN "business_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "business_connections" ADD CONSTRAINT "business_connections_owner_id_id_uq" UNIQUE("owner_id","id");--> statement-breakpoint
ALTER TABLE "contacts" ADD CONSTRAINT "contacts_owner_id_id_uq" UNIQUE("owner_id","id");--> statement-breakpoint
ALTER TABLE "contact_profiles" ADD CONSTRAINT "contact_profiles_owner_contact_fk" FOREIGN KEY ("owner_id","contact_id") REFERENCES "public"."contacts"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_bursts" ADD CONSTRAINT "conversation_bursts_owner_contact_fk" FOREIGN KEY ("owner_id","contact_id") REFERENCES "public"."contacts"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_owner_contact_fk" FOREIGN KEY ("owner_id","contact_id") REFERENCES "public"."contacts"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_owner_conn_fk" FOREIGN KEY ("owner_id","business_connection_id") REFERENCES "public"."business_connections"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_business_connection_id_business_connections_id_fk" FOREIGN KEY ("business_connection_id") REFERENCES "public"."business_connections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_owner_contact_fk" FOREIGN KEY ("owner_id","contact_id") REFERENCES "public"."contacts"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_drafts" ADD CONSTRAINT "reply_drafts_owner_contact_fk" FOREIGN KEY ("owner_id","contact_id") REFERENCES "public"."contacts"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_drafts" ADD CONSTRAINT "reply_drafts_owner_conn_fk" FOREIGN KEY ("owner_id","business_connection_id") REFERENCES "public"."business_connections"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "owner_profiles_one_active_uidx" ON "owner_personality_profiles" USING btree ("owner_id") WHERE "owner_personality_profiles"."is_active" = true;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_event_refs_check" CHECK ((
        ("outbox_events"."event_type" IN ('CONTACT_MSG', 'OWNER_MANUAL') AND "outbox_events"."owner_id" IS NOT NULL AND "outbox_events"."contact_id" IS NOT NULL)
        OR
        ("outbox_events"."event_type" = 'CONNECTION_CHANGED' AND "outbox_events"."business_connection_id" IS NOT NULL)
      ));