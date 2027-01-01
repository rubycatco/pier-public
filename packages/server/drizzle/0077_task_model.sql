-- T-2545: a Task may choose the model it is written with (`runtime`, `model`, `effort`, kept as an agent's own are), and each
-- Run keeps what it was started with, by which name, and whether its Task chose it. Null for every Task and every Run so far: a Task without
-- a choice is written with its assignee's model, as before, and a Run from before this counts as its agent's own.
-- It runs beside a server that still works, whose requests lock the two tables in either order. So it takes both at once or
-- neither, and asks again for ten seconds; then it fails (55P03), nothing is changed, and it can be run again.
DO $$
BEGIN
  FOR attempt IN 1..100 LOOP
    BEGIN
      LOCK TABLE "tasks", "runs" IN ACCESS EXCLUSIVE MODE NOWAIT;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 100 THEN RAISE; END IF;
    END;
    PERFORM pg_sleep(0.1);
  END LOOP;
END
$$;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "asked_model" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "asked_effort" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "asked_by_task" boolean;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "asked_name" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "runtime" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "model" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "effort" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD CONSTRAINT "tasks_model_check" CHECK (("tasks"."runtime" IS NULL) = ("tasks"."model" IS NULL) AND ("tasks"."effort" IS NULL OR "tasks"."model" IS NOT NULL));