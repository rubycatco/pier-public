-- T-2599, T-2600, T-2610: Saved, Day recap, `pier discuss` and `pier consult` are retired. The server before this release
-- neither reads nor writes any of this.
-- * What people had saved goes with its table; the messages themselves stay.
-- * When each finished turn started goes, and the index for finding the turns of one day: only Day recap used them. What
--   each turn used, and when it ended, stays.
-- * `position` and `flip_condition` were written for `pier discuss` alone, whose rows 0075 deleted: they are empty.
--
-- Dropping `saved_messages` also locks `messages` and `actors`, through its foreign keys. A server still at work takes
-- these tables in more than one order (a turn that ends, a usage page that is read), so waiting for them one by one can
-- deadlock. This takes all five at once or none: it lets go, and tries again every 50 ms, while anyone uses one of them,
-- and blocks nobody meanwhile. After 30 seconds it fails with 55P03 and nothing is changed: run the migration again.
DO $$
DECLARE
  give_up_at CONSTANT timestamptz := clock_timestamp() + interval '30 seconds';
BEGIN
  LOOP
    BEGIN
      LOCK TABLE "run_turn_usage", "panel_runs", "saved_messages", "messages", "actors" IN ACCESS EXCLUSIVE MODE NOWAIT;
      EXIT;
    EXCEPTION WHEN lock_not_available THEN
      IF clock_timestamp() >= give_up_at THEN
        RAISE;
      END IF;
    END;
    PERFORM pg_sleep(0.05);
  END LOOP;
END
$$;--> statement-breakpoint
DROP INDEX "idx_run_turn_usage_ended_at";--> statement-breakpoint
ALTER TABLE "run_turn_usage" DROP COLUMN "started_at";--> statement-breakpoint
ALTER TABLE "panel_runs" DROP COLUMN "position";--> statement-breakpoint
ALTER TABLE "panel_runs" DROP COLUMN "flip_condition";--> statement-breakpoint
DROP TABLE "saved_messages";
