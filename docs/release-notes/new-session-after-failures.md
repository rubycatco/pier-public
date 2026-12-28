## Fixed

- An agent whose turns keep failing in one conversation or Task no longer goes on with the same session each time. After
  two failures in a row, each further try begins a new session. A session whose content the model's provider refused used
  to fail all five times.
- When Pier has stopped trying and you mention the agent again, it now begins a new session, and is told where to read
  what it had been given. Where Pier had stopped before the upgrade, the first two tries still use the old session.
