CREATE TABLE "run_turn_usage" (
	"run_id" uuid NOT NULL,
	"turn_seq" integer NOT NULL,
	"ended_at" timestamp with time zone NOT NULL,
	"input_tokens" bigint NOT NULL,
	"cache_read_tokens" bigint,
	"cache_write_tokens" bigint,
	"output_tokens" bigint NOT NULL,
	"usage_by_model" jsonb DEFAULT '[]'::jsonb NOT NULL,
	CONSTRAINT "run_turn_usage_run_id_turn_seq_pk" PRIMARY KEY("run_id","turn_seq")
);
--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "cache_read_tokens" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "cache_write_tokens" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "input_tokens" bigint;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "usage_by_model" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "runtime" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "model" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "price_version" text;--> statement-breakpoint
ALTER TABLE "run_turn_usage" ADD CONSTRAINT "run_turn_usage_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE cascade ON UPDATE no action;