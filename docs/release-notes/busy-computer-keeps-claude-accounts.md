## Fixed

- Agents with a Claude account of their own no longer all stop when their computer is too busy for Claude Code to say who
  is signed in. Pier goes by the last answer for up to 15 minutes. A session that cannot be confirmed as it begins holds up
  only its own conversation, which is tried again after a minute in the same session; that no longer counts as a failed
  Run. Nothing runs on an account that was not confirmed. Update the server first, then each computer.
