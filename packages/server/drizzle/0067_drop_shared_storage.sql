-- T-1511: running as several servers on one database, and its shared storage, are retired. The server before this release
-- no longer writes the three tables below, and refuses to migrate or start while the first two have a row
-- (db/sharedStorage.ts). This asks once more, under locks that a write still under way has to finish before, so that no
-- agent's memory goes with its table. A refusal takes back every migration applied with this one.
LOCK TABLE "shared_storage", "memory_bundles" IN ACCESS EXCLUSIVE MODE;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "shared_storage") OR EXISTS (SELECT 1 FROM "memory_bundles") THEN
    RAISE EXCEPTION 'This database keeps the agents'' memory in shared storage, which this version of Pier no longer has. Nothing was changed. Go back to the version you ran before and follow "Return to local storage" in its docs/fly.md, then update again.';
  END IF;
END
$$;--> statement-breakpoint
DROP TABLE "memory_bundles" CASCADE;--> statement-breakpoint
DROP TABLE "server_leader" CASCADE;--> statement-breakpoint
DROP TABLE "shared_storage" CASCADE;
