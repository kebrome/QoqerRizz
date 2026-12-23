CREATE TYPE "public"."learning_job_scope" AS ENUM('CONTACT_ADAPTATION', 'GLOBAL_STYLE');--> statement-breakpoint
CREATE TYPE "public"."learning_job_status" AS ENUM('PENDING', 'RUNNING', 'COMPLETED', 'FAILED_PERMANENT');--> statement-breakpoint
CREATE TYPE "public"."learning_signal_type" AS ENUM('OWNER_MANUAL', 'DRAFT_EDITED', 'DRAFT_REJECTED');--> statement-breakpoint
ALTER TYPE "public"."outbox_event_type" ADD VALUE 'SEND_DRAFT';--> statement-breakpoint
CREATE TABLE "learning_jobs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"contact_id" uuid,
	"scope" "learning_job_scope" NOT NULL,
	"status" "learning_job_status" DEFAULT 'PENDING' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_run_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_until" timestamp with time zone,
	"lease_token" uuid,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "learning_signals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"contact_id" uuid,
	"scope" "learning_job_scope" NOT NULL,
	"signal_type" "learning_signal_type" NOT NULL,
	"idempotency_key" text NOT NULL,
	"payload_json" jsonb NOT NULL,
	"processed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "owners" ADD COLUMN "uncertainty_threshold" real DEFAULT 0.65 NOT NULL;--> statement-breakpoint
ALTER TABLE "learning_jobs" ADD CONSTRAINT "learning_jobs_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "learning_jobs" ADD CONSTRAINT "learning_jobs_owner_contact_fk" FOREIGN KEY ("owner_id","contact_id") REFERENCES "public"."contacts"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "learning_signals" ADD CONSTRAINT "learning_signals_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "learning_signals" ADD CONSTRAINT "learning_signals_owner_contact_fk" FOREIGN KEY ("owner_id","contact_id") REFERENCES "public"."contacts"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "learning_jobs_global_active_uidx" ON "learning_jobs" USING btree ("owner_id","scope") WHERE "learning_jobs"."contact_id" IS NULL AND "learning_jobs"."status" IN ('PENDING', 'RUNNING');--> statement-breakpoint
CREATE UNIQUE INDEX "learning_jobs_contact_active_uidx" ON "learning_jobs" USING btree ("owner_id","contact_id","scope") WHERE "learning_jobs"."contact_id" IS NOT NULL AND "learning_jobs"."status" IN ('PENDING', 'RUNNING');--> statement-breakpoint
CREATE INDEX "learning_jobs_claim_idx" ON "learning_jobs" USING btree ("status","next_run_at","lease_until");--> statement-breakpoint
CREATE UNIQUE INDEX "learning_signals_idempotency_uidx" ON "learning_signals" USING btree ("idempotency_key");--> statement-breakpoint
CREATE INDEX "learning_signals_unprocessed_idx" ON "learning_signals" USING btree ("owner_id","scope","processed_at","created_at");--> statement-breakpoint
CREATE INDEX "learning_signals_contact_unprocessed_idx" ON "learning_signals" USING btree ("owner_id","contact_id","scope","processed_at","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "outbox_events_reply_draft_uidx" ON "outbox_events" USING btree ("reply_draft_id") WHERE "outbox_events"."reply_draft_id" IS NOT NULL;