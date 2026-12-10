ALTER TABLE "runs" ADD COLUMN "last_context_tokens" integer;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "last_turn_ended_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "session_start" text;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_session_start_check" CHECK ("runs"."session_start" IS NULL OR "runs"."session_start" IN ('resumed', 'fresh', 'fresh_cold'));