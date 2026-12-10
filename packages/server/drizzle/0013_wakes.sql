CREATE TABLE "wakes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wake_number" bigserial NOT NULL,
	"agent_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"due_at" timestamp with time zone NOT NULL,
	"reason" text NOT NULL,
	"wake_depth" integer NOT NULL,
	"set_seq" bigint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"fired_at" timestamp with time zone,
	"canceled_at" timestamp with time zone,
	"canceled_by" uuid,
	CONSTRAINT "wakes_wake_number_unique" UNIQUE("wake_number"),
	CONSTRAINT "wakes_one_end_check" CHECK ("wakes"."fired_at" IS NULL OR "wakes"."canceled_at" IS NULL)
);
--> statement-breakpoint
ALTER TABLE "wakes" ADD CONSTRAINT "wakes_agent_id_actors_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."actors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wakes" ADD CONSTRAINT "wakes_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wakes" ADD CONSTRAINT "wakes_canceled_by_actors_id_fk" FOREIGN KEY ("canceled_by") REFERENCES "public"."actors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_wakes_pending_due" ON "wakes" USING btree ("due_at") WHERE "wakes"."fired_at" IS NULL AND "wakes"."canceled_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_wakes_pending_agent" ON "wakes" USING btree ("agent_id") WHERE "wakes"."fired_at" IS NULL AND "wakes"."canceled_at" IS NULL;