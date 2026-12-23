ALTER TABLE "outbox_events" DROP CONSTRAINT "outbox_events_event_refs_check";--> statement-breakpoint
ALTER TABLE "outbox_events" ADD CONSTRAINT "outbox_events_event_refs_check" CHECK ((
        ("outbox_events"."event_type" IN ('CONTACT_MSG', 'OWNER_MANUAL') AND "outbox_events"."owner_id" IS NOT NULL AND "outbox_events"."contact_id" IS NOT NULL AND "outbox_events"."business_connection_id" IS NOT NULL AND "outbox_events"."reply_draft_id" IS NULL)
        OR
        ("outbox_events"."event_type" = 'CONNECTION_CHANGED' AND "outbox_events"."business_connection_id" IS NOT NULL AND "outbox_events"."contact_id" IS NULL AND "outbox_events"."reply_draft_id" IS NULL)
        OR
        ("outbox_events"."event_type" = 'SEND_DRAFT' AND "outbox_events"."owner_id" IS NOT NULL AND "outbox_events"."contact_id" IS NOT NULL AND "outbox_events"."business_connection_id" IS NOT NULL AND "outbox_events"."reply_draft_id" IS NOT NULL)
      ));