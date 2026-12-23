DROP INDEX "conversation_bursts_owner_contact_uidx";--> statement-breakpoint
ALTER TABLE "conversation_bursts" ADD COLUMN "business_connection_id" uuid;--> statement-breakpoint
ALTER TABLE "conversation_bursts" ADD COLUMN "is_urgent" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "conversation_bursts" ADD COLUMN "processing_lease_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conversation_bursts" ADD COLUMN "processing_lease_token" uuid;--> statement-breakpoint
-- Staged backfill 1: unambiguous match via last_message_id
UPDATE "conversation_bursts" cb
SET "business_connection_id" = m."business_connection_id"
FROM "messages" m
WHERE cb."business_connection_id" IS NULL
  AND cb."last_message_id" IS NOT NULL
  AND m."id" = cb."last_message_id"
  AND m."owner_id" = cb."owner_id"
  AND m."contact_id" = cb."contact_id";--> statement-breakpoint
-- Staged backfill 2: unambiguous match when all messages for (owner_id, contact_id) share one connection
UPDATE "conversation_bursts" cb
SET "business_connection_id" = single_msg_conn."business_connection_id"
FROM (
  SELECT "owner_id", "contact_id", MIN("business_connection_id"::text)::uuid AS "business_connection_id"
  FROM "messages"
  GROUP BY "owner_id", "contact_id"
  HAVING COUNT(DISTINCT "business_connection_id") = 1
) single_msg_conn
WHERE cb."business_connection_id" IS NULL
  AND single_msg_conn."owner_id" = cb."owner_id"
  AND single_msg_conn."contact_id" = cb."contact_id";--> statement-breakpoint
-- Staged backfill 3: unambiguous match when the owner has exactly one business connection
UPDATE "conversation_bursts" cb
SET "business_connection_id" = single_owner_conn."id"
FROM (
  SELECT "owner_id", MIN("id"::text)::uuid AS "id"
  FROM "business_connections"
  WHERE "owner_id" IS NOT NULL
  GROUP BY "owner_id"
  HAVING COUNT(*) = 1
) single_owner_conn
WHERE cb."business_connection_id" IS NULL
  AND single_owner_conn."owner_id" = cb."owner_id";--> statement-breakpoint
-- Fail clearly if any historical burst row remains ambiguous/unmapped
DO $$
DECLARE
  unmapped_count integer;
BEGIN
  SELECT COUNT(*) INTO unmapped_count
  FROM "conversation_bursts"
  WHERE "business_connection_id" IS NULL;

  IF unmapped_count > 0 THEN
    RAISE EXCEPTION 'Migration 0005 aborted: % conversation_bursts row(s) could not be unambiguously mapped to a business_connection_id. Reconcile or clear unmapped burst rows before re-running.', unmapped_count;
  END IF;
END $$;--> statement-breakpoint
ALTER TABLE "conversation_bursts" ALTER COLUMN "business_connection_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "conversation_bursts" ADD CONSTRAINT "conversation_bursts_owner_conn_fk" FOREIGN KEY ("owner_id","business_connection_id") REFERENCES "public"."business_connections"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "conversation_bursts_owner_conn_contact_uidx" ON "conversation_bursts" USING btree ("owner_id","business_connection_id","contact_id");--> statement-breakpoint
CREATE INDEX "conversation_bursts_processing_lease_idx" ON "conversation_bursts" USING btree ("status","processing_lease_until");--> statement-breakpoint
CREATE INDEX "conversation_bursts_owner_conn_idx" ON "conversation_bursts" USING btree ("owner_id","business_connection_id");
