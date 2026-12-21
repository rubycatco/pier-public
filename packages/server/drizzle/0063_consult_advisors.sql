-- T-1386: a channel's advisors for `pier consult` (conversations/channelAdvisors.ts), panels of kind `consult` asking
-- them a question, each answer's session turn, and one running consult per asking agent and conversation. Every
-- channel starts with no advisors, so nothing changes until the owner sets some.
ALTER TABLE "panels" DROP CONSTRAINT "panels_kind_check";--> statement-breakpoint
ALTER TABLE "panels" DROP CONSTRAINT "panels_subject_kind_check";--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "advisors" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "panel_runs" ADD COLUMN "session" jsonb;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_running_consult_panel" ON "panels" USING btree ("requested_by","conversation_id") WHERE "panels"."kind" = 'consult' AND "panels"."status" = 'running';--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_advisors_check" CHECK ("conversations"."advisors" = '[]'::jsonb OR "conversations"."kind" IN ('channel', 'private'));--> statement-breakpoint
ALTER TABLE "panels" ADD CONSTRAINT "panels_kind_check" CHECK ("panels"."kind" IN ('discuss', 'review', 'consult'));--> statement-breakpoint
ALTER TABLE "panels" ADD CONSTRAINT "panels_subject_kind_check" CHECK ("panels"."subject_kind" IN ('message', 'plan_message', 'plan_doc', 'code', 'question'));