CREATE TABLE "panel_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"panel_id" uuid NOT NULL,
	"runner_id" uuid,
	"ordinal" integer DEFAULT 0 NOT NULL,
	"runtime" text NOT NULL,
	"model" text,
	"price_version" text,
	"status" text NOT NULL,
	"position" text,
	"flip_condition" text,
	"body" text,
	"failure_reason" text,
	"input_new_tokens" bigint,
	"cache_read_tokens" bigint,
	"cache_write_tokens" bigint,
	"output_tokens" bigint,
	"input_tokens" bigint,
	"usage_by_model" jsonb,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	"activity_summary" text,
	"last_activity_at" timestamp with time zone,
	CONSTRAINT "panel_runs_status_check" CHECK ("panel_runs"."status" IN ('running', 'completed', 'failed', 'timed_out', 'aborted', 'unavailable'))
);
--> statement-breakpoint
CREATE TABLE "panels" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"trigger" text DEFAULT 'manual' NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"conversation_id" uuid NOT NULL,
	"task_id" uuid,
	"requested_by" uuid NOT NULL,
	"idempotency_key" text,
	"wake_depth" integer DEFAULT 0 NOT NULL,
	"subject_kind" text NOT NULL,
	"subject" jsonb NOT NULL,
	"source_message_id" uuid,
	"source_doc_id" uuid,
	"source_doc_version" integer,
	"repo_key" text,
	"repo_path" text,
	"base_ref" text,
	"base_commit" text,
	"head_commit" text,
	"pr_number" integer,
	"carried_findings" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"open_findings" jsonb,
	"resolved_findings" jsonb,
	"verdict" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deadline_at" timestamp with time zone NOT NULL,
	"settled_at" timestamp with time zone,
	"settled_message_id" uuid,
	"not_woken" jsonb,
	CONSTRAINT "panels_kind_check" CHECK ("panels"."kind" IN ('discuss', 'review')),
	CONSTRAINT "panels_trigger_check" CHECK ("panels"."trigger" IN ('manual', 'pr')),
	CONSTRAINT "panels_status_check" CHECK ("panels"."status" IN ('running', 'completed', 'failed', 'canceled')),
	CONSTRAINT "panels_subject_kind_check" CHECK ("panels"."subject_kind" IN ('message', 'plan_message', 'plan_doc', 'code')),
	CONSTRAINT "panels_verdict_check" CHECK ("panels"."verdict" IS NULL OR "panels"."verdict" IN ('pass', 'findings', 'error')),
	CONSTRAINT "panels_task_kind_check" CHECK (("panels"."kind" = 'review') = ("panels"."task_id" IS NOT NULL)),
	CONSTRAINT "panels_settled_check" CHECK (("panels"."status" = 'running') = ("panels"."settled_at" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "panel_runs" ADD CONSTRAINT "panel_runs_panel_id_panels_id_fk" FOREIGN KEY ("panel_id") REFERENCES "public"."panels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "panel_runs" ADD CONSTRAINT "panel_runs_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "panels" ADD CONSTRAINT "panels_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "panels" ADD CONSTRAINT "panels_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "panels" ADD CONSTRAINT "panels_requested_by_actors_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."actors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "panels" ADD CONSTRAINT "panels_source_message_id_messages_id_fk" FOREIGN KEY ("source_message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "panels" ADD CONSTRAINT "panels_source_doc_id_docs_id_fk" FOREIGN KEY ("source_doc_id") REFERENCES "public"."docs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "panels" ADD CONSTRAINT "panels_settled_message_id_messages_id_fk" FOREIGN KEY ("settled_message_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_panel_runs_panel" ON "panel_runs" USING btree ("panel_id","ordinal");--> statement-breakpoint
CREATE INDEX "idx_panel_runs_running_runner" ON "panel_runs" USING btree ("runner_id") WHERE "panel_runs"."status" = 'running';--> statement-breakpoint
CREATE INDEX "idx_panel_runs_started_at" ON "panel_runs" USING btree ("started_at");--> statement-breakpoint
CREATE UNIQUE INDEX "uq_running_task_panel" ON "panels" USING btree ("task_id") WHERE "panels"."task_id" IS NOT NULL AND "panels"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_running_discuss_panel" ON "panels" USING btree ("conversation_id") WHERE "panels"."kind" = 'discuss' AND "panels"."status" = 'running';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_panels_idempotency" ON "panels" USING btree ("requested_by","conversation_id","idempotency_key") WHERE "panels"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_auto_pr_review_panel" ON "panels" USING btree ("task_id","repo_key","base_commit","head_commit") WHERE "panels"."trigger" = 'pr';--> statement-breakpoint
CREATE INDEX "idx_panels_running_deadline" ON "panels" USING btree ("deadline_at") WHERE "panels"."status" = 'running';--> statement-breakpoint
CREATE INDEX "idx_panels_task_settled" ON "panels" USING btree ("task_id","settled_at");