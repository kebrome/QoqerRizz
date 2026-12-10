ALTER TABLE "outbox_events" DROP CONSTRAINT "outbox_events_event_refs_check";--> statement-breakpoint
ALTER TABLE "outbox_events" DROP CONSTRAINT "outbox_events_business_connection_id_business_connections_id_fk";
--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_owner_conn_fk" FOREIGN KEY ("owner_id","business_connection_id") REFERENCES "public"."business_connections"("owner_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_business_connection_id_business_connections_id_fk" FOREIGN KEY ("business_connection_id") REFERENCES "public"."business_connections"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_event_refs_check" CHECK ((
        ("outbox_events"."event_type" IN ('CONTACT_MSG', 'OWNER_MANUAL') AND "outbox_events"."owner_id" IS NOT NULL AND "outbox_events"."contact_id" IS NOT NULL AND "outbox_events"."business_connection_id" IS NOT NULL)
        OR
        ("outbox_events"."event_type" = 'CONNECTION_CHANGED' AND "outbox_events"."business_connection_id" IS NOT NULL AND "outbox_events"."contact_id" IS NULL)
      ));