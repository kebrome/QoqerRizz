CREATE TABLE "burst_messages" (
	"burst_id" uuid NOT NULL,
	"generation" integer NOT NULL,
	"message_id" uuid NOT NULL,
	"owner_id" uuid NOT NULL,
	"business_connection_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "burst_messages_pk" PRIMARY KEY("burst_id","generation","message_id")
);
--> statement-breakpoint
ALTER TABLE "burst_messages" ADD CONSTRAINT "burst_messages_burst_id_conversation_bursts_id_fk" FOREIGN KEY ("burst_id") REFERENCES "public"."conversation_bursts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "burst_messages" ADD CONSTRAINT "burst_messages_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "burst_messages" ADD CONSTRAINT "burst_messages_owner_id_owners_id_fk" FOREIGN KEY ("owner_id") REFERENCES "public"."owners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "burst_messages" ADD CONSTRAINT "burst_messages_owner_conn_fk" FOREIGN KEY ("owner_id","business_connection_id") REFERENCES "public"."business_connections"("owner_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "burst_messages_burst_gen_idx" ON "burst_messages" USING btree ("burst_id","generation");