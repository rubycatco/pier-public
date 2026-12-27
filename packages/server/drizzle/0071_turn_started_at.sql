-- T-2178: when each turn started, kept past the week of `wake_traces`. Turns so far stay without: a turn's start is
-- moved here as its record there is deleted (runs/wakeTraces.ts `forgetOldTraces`), those of the last week included.
ALTER TABLE "run_turn_usage" ADD COLUMN "started_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "idx_run_turn_usage_ended_at" ON "run_turn_usage" USING btree ("ended_at");