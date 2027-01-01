-- T-2544: calls of `pier exec` are panels of a kind of their own, and each model's row keeps the full name it was called by.
-- Null for every row so far, which nothing reads. `panels` goes before `panel_runs`, the order in which settling locks them.
ALTER TABLE "panels" DROP CONSTRAINT "panels_kind_check";--> statement-breakpoint
ALTER TABLE "panels" DROP CONSTRAINT "panels_subject_kind_check";--> statement-breakpoint
ALTER TABLE "panel_runs" ADD COLUMN "name" text;--> statement-breakpoint
ALTER TABLE "panels" ADD CONSTRAINT "panels_kind_check" CHECK ("panels"."kind" IN ('discuss', 'review', 'consult', 'exec'));--> statement-breakpoint
ALTER TABLE "panels" ADD CONSTRAINT "panels_subject_kind_check" CHECK ("panels"."subject_kind" IN ('message', 'plan_message', 'plan_doc', 'code', 'question', 'exec'));