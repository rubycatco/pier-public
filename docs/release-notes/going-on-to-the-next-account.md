## New

- An agent can have several Claude accounts, in order, and goes on to the next by itself when one is used up. Each turn
  begins on the first account with some of its included usage left, and the agent comes back to an earlier one once that
  has usage again. The conversation goes along, in a session with a new id, and is sent again as a whole; what Claude
  Code wrote into it still names the old id. Set the order in
  the agent's settings under **Claude account**. Update the computer first: with an older daemon a change of account
  begins a new session. "Going on to the next account when one is used up" in `docs/running-agents.md` says when an
  account counts as used up, and what else to know.

## Changed

- An agent with a Claude account of its own, also with a single one, now stops at 95% of the plan's included usage and
  waits for the reset, where it used to go on until Claude said that the limit was reached. Agents that use the
  computer's default go on as before.
