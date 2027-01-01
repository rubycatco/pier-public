-- T-2661: an agent may have a live Run in each of several conversations outside its Tasks. A conversation still has at most
-- one of an agent's, which the new index holds; in how many it may be at work at once the server decides. No Run there is
-- now breaks the new rule: the index before allowed one an agent.
-- It runs beside a server that still works. Dropping an index takes the whole table, so it waits for it a little at a
-- time, for ten seconds, and lets the others through; then it fails (55P03), nothing is changed, and it can be run again.
DO $$
BEGIN
  FOR attempt IN 1..100 LOOP
    BEGIN
      LOCK TABLE "runs" IN ACCESS EXCLUSIVE MODE NOWAIT;
      RETURN;
    EXCEPTION WHEN lock_not_available THEN
      IF attempt = 100 THEN RAISE; END IF;
    END;
    PERFORM pg_sleep(0.1);
  END LOOP;
END
$$;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_active_conversation_run" ON "runs" USING btree ("agent_id","target_conversation_id") WHERE "runs"."task_id" IS NULL AND "runs"."status" IN ('starting', 'running', 'idle');--> statement-breakpoint
DROP INDEX "uq_active_coordinator_run";