## Changed

- An agent with Claude accounts of its own no longer waits for Pier to read an account's usage before each turn. While
  what was read before says that the account is far from used up, the turn begins at once and the usage is read
  meanwhile. That is an estimate: if usage rises much faster than usual, some turns can begin past 95% of the plan's
  included usage, and go on at your expense if extra usage is on. "Going on to the next account when one is used up"
  in `docs/running-agents.md` says how it is reckoned.

## Fixed

- On a very busy computer, agents no longer stop, or change to another Claude account, because the usage of an account
  with plenty left could not be read in time. Where Pier does have to wait for it, it asks again every 2 minutes, no
  longer up to 15 minutes apart.
