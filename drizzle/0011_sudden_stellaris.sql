CREATE TABLE "ai_inference_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"owner_id" uuid NOT NULL,
	"contact_id" uuid NOT NULL,
	"burst_id" uuid NOT NULL,
	"burst_generation" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "ai_inference_attempts" ADD CONSTRAINT "ai_inference_attempts_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_inference_attempts" ADD CONSTRAINT "ai_inference_attempts_owner_contact_fk" FOREIGN KEY ("owner_id","contact_id") REFERENCES "public"."contacts"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "ai_inference_attempts_owner_created_idx" ON "ai_inference_attempts" USING btree ("owner_id","created_at");--> statement-breakpoint
CREATE INDEX "ai_inference_attempts_contact_created_idx" ON "ai_inference_attempts" USING btree ("owner_id","contact_id","created_at");