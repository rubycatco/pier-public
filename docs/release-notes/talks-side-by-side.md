## New

- An agent can answer in several conversations at once. Set `PIER_TALKS_PER_AGENT` on the server to how many, such as
  `3`, and restart it. It stays at 1 until you do: what is asked in a second thread then waits for the turn in the first
  to end, as before. Tasks are not counted, and the limit on turns at once on each computer does not change. An agent's
  sessions do not hear each other, so each is told where the others are at work.
