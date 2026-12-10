CREATE TABLE "runtime_usage_snapshots" (
	"runner_id" uuid NOT NULL,
	"runtime" text NOT NULL,
	"usage" jsonb NOT NULL,
	"read_at" timestamp with time zone NOT NULL,
	"reset_spent_at" timestamp with time zone,
	CONSTRAINT "runtime_usage_snapshots_runner_id_runtime_pk" PRIMARY KEY("runner_id","runtime")
);
--> statement-breakpoint
ALTER TABLE "runtime_usage_snapshots" ADD CONSTRAINT "runtime_usage_snapshots_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;