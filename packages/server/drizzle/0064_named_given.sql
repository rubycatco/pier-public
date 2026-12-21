-- T-1456: the messages elsewhere naming a Task that its assignee's turns were given (runs/namedElsewhere.ts). Empty
-- for every row, so nothing is taken as given before it is shown.
ALTER TABLE "read_states" ADD COLUMN "named_given" uuid[] DEFAULT '{}'::uuid[] NOT NULL;