-- T-2503: a Task's Run may start on another computer than its agent's own (`away`), and whether a turn began in a Run is kept
-- from its start (`turn_began`), as a turn that is interrupted says nothing more. A new Run is false there until its first
-- turn. Both are null for every Run so far: what those did is told by what they spent and their session, and they give no
-- computer an agent's memory.
ALTER TABLE "runs" ADD COLUMN "away" boolean;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "turn_began" boolean;