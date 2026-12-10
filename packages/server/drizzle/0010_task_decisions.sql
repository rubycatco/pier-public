CREATE TABLE "task_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"task_id" uuid NOT NULL,
	"decision" text NOT NULL,
	"request" text,
	"requested_by" uuid,
	"decided_by" uuid NOT NULL,
	"note" text,
	"decided_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_decisions_decision_check" CHECK ("task_decisions"."decision" IN ('approved', 'declined'))
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "waiting_for_id" uuid;--> statement-breakpoint
ALTER TABLE "task_decisions" ADD CONSTRAINT "task_decisions_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_decisions" ADD CONSTRAINT "task_decisions_requested_by_actors_id_fk" FOREIGN KEY ("requested_by") REFERENCES "public"."actors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_decisions" ADD CONSTRAINT "task_decisions_decided_by_actors_id_fk" FOREIGN KEY ("decided_by") REFERENCES "public"."actors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "task_decisions_task_idx" ON "task_decisions" USING btree ("task_id","decided_at");--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_waiting_for_id_actors_id_fk" FOREIGN KEY ("waiting_for_id") REFERENCES "public"."actors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tasks_waiting_for_idx" ON "tasks" USING btree ("waiting_for_id") WHERE "tasks"."waiting_for_id" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_waiting_for_check" CHECK ("tasks"."waiting_for_id" IS NULL OR "tasks"."waiting_on" IN ('answer', 'approval'));--> statement-breakpoint
-- Tasks already waiting for a person wait for whoever made them, or else the oldest owner: the first of these
-- who can see the Task (its Home's audience, as conversations/access.ts decides). With nobody, nobody.
UPDATE "tasks" SET "waiting_for_id" = (
	SELECT "a"."id" FROM "actors" "a"
	JOIN "conversations" "w" ON "w"."id" = "tasks"."workroom_conversation_id"
	LEFT JOIN "conversations" "h" ON "h"."id" = "w"."parent_conversation_id"
	WHERE "a"."kind" = 'human' AND ("a"."id" = "tasks"."created_by" OR "a"."role" = 'owner')
		AND ("h"."id" IS NULL OR "h"."kind" = 'channel' OR ("h"."kind" IN ('private', 'dm') AND EXISTS (
			SELECT 1 FROM "conversation_members" "m" WHERE "m"."conversation_id" = "h"."id" AND "m"."actor_id" = "a"."id")))
	ORDER BY ("a"."id" = "tasks"."created_by") DESC, "a"."created_at", "a"."id"
	LIMIT 1
) WHERE "waiting_on" IN ('answer', 'approval');
