## Fixed

- An agent whose turn failed after it answered a Task's question is given the turn again with that question and what was said with it. It used to be given no messages at all.
- An agent is no longer told that a Task still waits for its answer, or that another agent has not answered, once that question was answered, replaced or withdrawn.
- In a Task on hold, a failed turn is no longer done again only for something said there before the agent had the Task.
