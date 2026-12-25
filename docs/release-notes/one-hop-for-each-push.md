## Fixed

- The checks and the two Codex reviews of one commit now take one hop of the limit on agents waking each other. Before,
  they took three, so an agent close to the limit could be woken by the first of them and not by the rest, and its Task
  stopped until someone wrote there.
