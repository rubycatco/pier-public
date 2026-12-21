-- T-1344: the GitHub repositories a channel follows, each with the time its merged and closed pull requests are
-- written from (tasks/repoPulls.ts). Empty for every conversation, so nothing changes until the owner sets one.
ALTER TABLE "conversations" ADD COLUMN "github_repos" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_github_repos_check" CHECK ("conversations"."github_repos" = '[]'::jsonb OR "conversations"."kind" IN ('channel', 'private'));