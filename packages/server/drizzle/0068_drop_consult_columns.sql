-- T-1554: `pier consult` and channels' advisors are retired. The server before this release already neither reads nor
-- writes these two columns. Every card of a consult holds its answers and sessions in its message, so nothing shown is
-- lost; the advisors a channel had are. The two indexes only kept a second consult or `pier discuss` (T-1397) from
-- starting beside a running one, and nothing starts either now. `panels` goes before `conversations`, the order in
-- which settling a review locks them.
DROP INDEX "uq_running_discuss_panel";--> statement-breakpoint
DROP INDEX "uq_running_consult_panel";--> statement-breakpoint
ALTER TABLE "panel_runs" DROP COLUMN "session";--> statement-breakpoint
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_advisors_check";--> statement-breakpoint
ALTER TABLE "conversations" DROP COLUMN "advisors";
