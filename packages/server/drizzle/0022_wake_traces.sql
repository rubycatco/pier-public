CREATE TABLE "wake_trace_sources" (
	"trace_id" uuid NOT NULL,
	"message_id" uuid NOT NULL,
	CONSTRAINT "wake_trace_sources_trace_id_message_id_pk" PRIMARY KEY("trace_id","message_id")
);
--> statement-breakpoint
CREATE TABLE "wake_traces" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"seq" bigserial NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"step" text NOT NULL,
	"reason" text,
	"agent_id" uuid,
	"conversation_id" uuid,
	"run_id" uuid,
	"delivery_seq" bigint,
	"turn_seq" integer,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"dedupe_key" text,
	CONSTRAINT "wake_traces_dedupe_key_unique" UNIQUE("dedupe_key"),
	CONSTRAINT "wake_traces_step_check" CHECK ("wake_traces"."step" IN ('waiting', 'run_started', 'delivered', 'run_stopped', 'inbox_notice', 'not_woken', 'broadcast_unread_only', 'turn_start', 'turn_end', 'received', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "wake_trace_sources" ADD CONSTRAINT "wake_trace_sources_trace_id_wake_traces_id_fk" FOREIGN KEY ("trace_id") REFERENCES "public"."wake_traces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wake_trace_sources" ADD CONSTRAINT "wake_trace_sources_message_id_messages_id_fk" FOREIGN KEY ("message_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wake_traces" ADD CONSTRAINT "wake_traces_agent_id_actors_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."actors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wake_traces" ADD CONSTRAINT "wake_traces_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wake_traces" ADD CONSTRAINT "wake_traces_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_wake_trace_sources_message" ON "wake_trace_sources" USING btree ("message_id");--> statement-breakpoint
CREATE INDEX "idx_wake_traces_at" ON "wake_traces" USING btree ("at");--> statement-breakpoint
CREATE INDEX "idx_wake_traces_agent" ON "wake_traces" USING btree ("agent_id","at");--> statement-breakpoint
CREATE INDEX "idx_wake_traces_conversation" ON "wake_traces" USING btree ("conversation_id","at");--> statement-breakpoint
CREATE INDEX "idx_wake_traces_run" ON "wake_traces" USING btree ("run_id","at");