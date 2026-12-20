-- T-1136: a question given to an agent in a turn that ended well, and still unanswered two hours later, is asked
-- again (obligations/recall.ts). That a turn ended well with it is told by `given_run_id`, which the servers before
-- also set when a Run was stopped or given up on, and keep setting until one of this release takes over (fly.toml
-- `release_command`). So no question given before then is called again: that server clears the field for them, once,
-- before it hands anyone anything (obligations/switch.ts). This marks the column for it.
COMMENT ON COLUMN "obligations"."given_run_id" IS 'T-1136 recall baseline';
