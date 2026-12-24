## Fixed

- Stopping an agent no longer drops what you had just written to it. A message handed to the agent while it worked, and
  not yet taken by its coding agent program when you stopped it, now starts a new turn. What the program had already
  taken stays stopped. Claude Code still counts as having taken a message as soon as it is passed to it, even while it
  waits for a long command.
