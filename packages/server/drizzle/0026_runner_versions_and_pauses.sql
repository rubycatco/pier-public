ALTER TABLE "runners" ADD COLUMN "version" text;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "build_sha" text;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "protocols" jsonb;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "pause_id" text;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "pause_by" text;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "pause_reason" text;--> statement-breakpoint
ALTER TABLE "runners" ADD COLUMN "paused_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_pause_by_check" CHECK ("runners"."pause_by" IN ('upgrade', 'owner'));--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_pause_whole_check" CHECK (("runners"."pause_id" IS NULL) = ("runners"."pause_by" IS NULL) AND ("runners"."pause_id" IS NULL) = ("runners"."paused_at" IS NULL) AND ("runners"."pause_id" IS NULL) = ("runners"."pause_reason" IS NULL));