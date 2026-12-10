ALTER TABLE "runs" ADD COLUMN "turn_from" integer;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "failure_reason" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "retry_through" integer;--> statement-breakpoint
CREATE INDEX "idx_runs_retry" ON "runs" USING btree ("agent_id") WHERE "runs"."retry_through" IS NOT NULL;