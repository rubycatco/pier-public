## Changed

- From this version on, Pier refuses to start on a database that a newer version has migrated. Its `migrate` service changes nothing, stops and says what to do: start the newer version again, or restore the backup from before the upgrade. "Go back to an earlier version" in `docs/self-hosting.md` has the steps.
