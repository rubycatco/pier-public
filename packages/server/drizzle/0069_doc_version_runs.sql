-- T-1722: which Run wrote a Doc's version, and the reply that shows the change. Versions from before stay without: nothing
-- says for sure what they were made for. The lines are counted when the reply is stored (docs/docChanges.ts).
ALTER TABLE "doc_versions" ADD COLUMN "run_id" uuid;--> statement-breakpoint
ALTER TABLE "doc_versions" ADD COLUMN "reply_id" uuid;--> statement-breakpoint
ALTER TABLE "doc_versions" ADD COLUMN "lines_added" integer;--> statement-breakpoint
ALTER TABLE "doc_versions" ADD COLUMN "lines_removed" integer;--> statement-breakpoint
ALTER TABLE "doc_versions" ADD CONSTRAINT "doc_versions_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_versions" ADD CONSTRAINT "doc_versions_reply_id_messages_id_fk" FOREIGN KEY ("reply_id") REFERENCES "public"."messages"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_doc_versions_run" ON "doc_versions" USING btree ("run_id") WHERE "doc_versions"."run_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_doc_versions_reply" ON "doc_versions" USING btree ("reply_id") WHERE "doc_versions"."reply_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_runs_task" ON "runs" USING btree ("task_id") WHERE "runs"."task_id" IS NOT NULL;