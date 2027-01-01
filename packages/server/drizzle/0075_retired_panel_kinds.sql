-- T-2610: `pier discuss` and `pier consult` are gone, and now what they left goes too. A card keeps its message, number, time
-- and sender, so that what refers to it still opens; its text is replaced along with its structure, since a card's text may be
-- passed on by `pier exec` only as far as that structure allows. The question somebody asked is another message, untouched.
UPDATE "messages"
SET "content" = 'The result of a retired command, `pier discuss` or `pier consult`, was here. It was deleted when Pier removed what was left of them.',
    "metadata" = "metadata" - 'panel'
WHERE "kind" = 'event' AND "metadata" -> 'panel' ->> 'kind' IN ('discuss', 'consult');--> statement-breakpoint
-- Doc events from before `doc_status` was written say it only in their words. With the key, those words need no reading.
UPDATE "messages"
SET "metadata" = "messages"."metadata" || jsonb_build_object('doc_status', CASE WHEN "messages"."content" LIKE 'Settled %' THEN 'settled' ELSE 'working' END)
FROM "conversations"
WHERE "conversations"."id" = "messages"."conversation_id"
  AND "conversations"."kind" = 'doc'
  AND "messages"."kind" = 'event'
  AND NOT ("messages"."metadata" ? 'doc_status')
  AND "messages"."content" ~ '^(Settled D-[0-9]+ at version [0-9]+|D-[0-9]+ is working again)$';--> statement-breakpoint
-- Their runs, with the answers and the tokens spent, go with them. `panels` goes before `panel_runs`, as settling locks them.
DELETE FROM "panels" WHERE "kind" IN ('discuss', 'consult');--> statement-breakpoint
ALTER TABLE "panels" DROP CONSTRAINT "panels_kind_check";--> statement-breakpoint
ALTER TABLE "panels" DROP CONSTRAINT "panels_subject_kind_check";--> statement-breakpoint
ALTER TABLE "panels" ADD CONSTRAINT "panels_kind_check" CHECK ("panels"."kind" IN ('review', 'exec'));--> statement-breakpoint
ALTER TABLE "panels" ADD CONSTRAINT "panels_subject_kind_check" CHECK ("panels"."subject_kind" IN ('plan_message', 'plan_doc', 'code', 'exec'));
