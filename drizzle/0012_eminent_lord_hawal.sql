ALTER TYPE "public"."burst_status" ADD VALUE 'FAILED';--> statement-breakpoint
ALTER TABLE "conversation_bursts" ADD COLUMN "attempt_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "conversation_bursts" ADD COLUMN "last_failure_code" text;--> statement-breakpoint
ALTER TABLE "conversation_bursts" ADD COLUMN "last_failure_reason" text;--> statement-breakpoint
ALTER TABLE "conversation_bursts" ADD COLUMN "last_failure_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "conversation_bursts" ADD COLUMN "failed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "conversation_bursts_failed_idx" ON "conversation_bursts" USING btree ("status","failed_at");