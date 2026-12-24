-- T-1741: back-reference GIN index for doc_versions and seven hot-path indexes.
-- Acquire SHARE locks on all seven tables upfront with NOWAIT so a migration
-- running beside a live server fails fast (55P03) and rolls back cleanly rather
-- than deadlocking (40P01) against concurrent writes that touch tables in
-- differing orders (such as createTask, threadDelete, and changeDoc).
LOCK TABLE "tasks", "runs", "panels", "conversations", "messages", "read_states", "doc_versions" IN SHARE MODE NOWAIT;--> statement-breakpoint
CREATE INDEX "idx_tasks_origin_message" ON "tasks" USING btree ("origin_message_id") WHERE "tasks"."origin_message_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_runs_target_conversation" ON "runs" USING btree ("target_conversation_id");--> statement-breakpoint
CREATE INDEX "idx_panels_conversation" ON "panels" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "idx_conversations_parent_kind" ON "conversations" USING btree ("parent_conversation_id","kind");--> statement-breakpoint
CREATE INDEX "idx_messages_pr_result" ON "messages" USING btree ("conversation_id","conv_seq") WHERE "messages"."kind" = 'event' AND "messages"."metadata" ? 'pr_result';--> statement-breakpoint
CREATE INDEX "idx_messages_non_pr_event_created_at" ON "messages" USING btree ("created_at") WHERE "messages"."kind" = 'event' AND NOT ("messages"."metadata" ? 'pr_result');--> statement-breakpoint
CREATE INDEX "idx_read_states_target" ON "read_states" USING btree ("target_kind","target_id");--> statement-breakpoint
CREATE INDEX "idx_doc_versions_ref_keys" ON "doc_versions" USING gin (pier_ref_keys("content"));
