-- From this release on, the open rows of who owes a response decide whom Pier hands messages to (T-1136). The server
-- before it keeps serving by the rules before until one of this release takes over (fly.toml `release_command`), so
-- the switch is made then, once, by that server, before it hands anyone anything (obligations/switch.ts). This marks
-- the table with when the release began.
DO $$ BEGIN
  EXECUTE format('COMMENT ON TABLE "obligations" IS %L', 'T-1136 switch ' || to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'));
END $$;
