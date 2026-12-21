-- T-1305: what went live of other repositories, read from their GitHub deployments (tasks/releaseWatch.ts), is kept
-- beside the server's own builds: one row per deployment, with the pull requests known to be in it or not. Rows get
-- an id of their own: two deployments may share a commit and a second, and `commit` + `built_at` stays the key only
-- of the server's own builds (`repo` null), which keep their rows as they were.
ALTER TABLE "release_announcements" DROP CONSTRAINT "release_announcements_commit_built_at_pk";--> statement-breakpoint
ALTER TABLE "release_announcements" ADD COLUMN "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL;--> statement-breakpoint
ALTER TABLE "release_announcements" ADD COLUMN "repo" text;--> statement-breakpoint
ALTER TABLE "release_announcements" ADD COLUMN "deployment_id" bigint;--> statement-breakpoint
ALTER TABLE "release_announcements" ADD COLUMN "live_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "release_announcements" ADD COLUMN "prs" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "release_announcements_build" ON "release_announcements" USING btree ("commit","built_at") WHERE "release_announcements"."repo" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "release_announcements_deployment" ON "release_announcements" USING btree ("repo","deployment_id");