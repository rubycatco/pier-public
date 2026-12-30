## Before you upgrade

- Nothing changes until you choose a Claude account for an agent or a computer. Once an agent has used another account
  than its computer's own sign-in, take care before you go back to a version from before this one: first turn Claude Code
  off on that computer under **Computers**, and let its Runs at work finish. Keep it off until the server is again on a
  version that knows of accounts. An older one does not tell the accounts apart: it would try to go on with a session of
  another account on the computer's own sign-in.

## New

- Several Claude accounts on one computer, side by side. Sign in to each with Claude Code, in a folder of its own, and
  choose which one an agent uses, or a default for the computer. Each account has its own usage, and its own wait when it
  reaches a limit. While a chosen account cannot be used, its agents' messages wait: no other account is used instead.
  Choose the account in the agent's settings, and the default under **Computers** → **Account limits**, which shows what
  each account has left and has the command to sign in to one more. Update the computer first. "Several Claude accounts
  on one computer" in `docs/running-agents.md` has the steps.
- `pier runners --usage` lists the usage of each of a computer's Claude accounts.

## Changed

- An account that reached its usage limit now waits as long as it should. A turn that was already at work, and then ended
  well, used to end the wait, so Pier tried the account again too soon.
- Only the owner is shown the email of the account whose usage is read. Admin agents see the usage without it.
