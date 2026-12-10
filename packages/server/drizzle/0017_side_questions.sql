CREATE TABLE "side_questions" (
	"id" uuid PRIMARY KEY NOT NULL,
	"run_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"runner_id" uuid NOT NULL,
	"asked_by" uuid,
	"runtime" text,
	"model" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"failure" text,
	"input_new_tokens" bigint,
	"cache_read_tokens" bigint,
	"cache_write_tokens" bigint,
	"output_tokens" bigint,
	"asked_at" timestamp with time zone DEFAULT now() NOT NULL,
	"answered_at" timestamp with time zone,
	CONSTRAINT "side_questions_status_check" CHECK ("side_questions"."status" IN ('pending', 'answered', 'failed', 'timed_out')),
	CONSTRAINT "side_questions_failure_check" CHECK ("side_questions"."failure" IS NULL OR "side_questions"."failure" IN ('not_running', 'no_conversation', 'unsupported', 'busy', 'timed_out', 'failed'))
);
--> statement-breakpoint
ALTER TABLE "side_questions" ADD CONSTRAINT "side_questions_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "side_questions" ADD CONSTRAINT "side_questions_agent_id_actors_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."actors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "side_questions" ADD CONSTRAINT "side_questions_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "side_questions" ADD CONSTRAINT "side_questions_asked_by_actors_id_fk" FOREIGN KEY ("asked_by") REFERENCES "public"."actors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_side_questions_run" ON "side_questions" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "idx_side_questions_pending" ON "side_questions" USING btree ("asked_at") WHERE "side_questions"."status" = 'pending';