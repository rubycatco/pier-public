## Fixed

- Stopping an agent no longer drops what you had just written to it. A message handed to the agent while it worked, and
  not yet taken by its coding agent program when you stopped it, now starts a new turn. What the program had already
  taken stays stopped. Claude Code takes a message only once the command it is running has ended, so what you write
  during a long command is kept too.
