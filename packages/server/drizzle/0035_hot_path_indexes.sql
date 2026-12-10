CREATE INDEX "idx_messages_chat_conversation" ON "messages" USING btree ("conversation_id") WHERE "messages"."kind" = 'chat';--> statement-breakpoint
CREATE INDEX "idx_runs_started_at" ON "runs" USING btree ("started_at");--> statement-breakpoint
CREATE INDEX "idx_tasks_open_number" ON "tasks" USING btree ("task_number") WHERE "tasks"."status" IN ('backlog', 'todo', 'in_progress', 'waiting');--> statement-breakpoint
DROP INDEX "uq_active_task_run";--> statement-breakpoint
CREATE UNIQUE INDEX "uq_active_task_run" ON "runs" USING btree ("task_id") WHERE "runs"."status" IN ('starting', 'running', 'idle');
