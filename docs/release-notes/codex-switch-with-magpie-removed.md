## Before you upgrade

- After the server, update the daemon on each computer where you spend Codex limit resets. Until then its Codex card
  offers none, and a reset you try again is refused. After the update, press **Refresh** on the card, check the account
  and how many resets it holds, and confirm there.

## Removed

- Switching Codex between the accounts magpie keeps, and listing them in **All accounts**. Choose **Sign in to another
  account** on the Codex card instead, and confirm the code in ChatGPT. Pier still switches Claude Code with magpie, and
  leaves magpie and the accounts it keeps on your computers as they are. If magpie switches Codex to another account,
  manually or automatically, press **Refresh** on its card and check the account before you spend a limit reset.
- Codex in the HTTP API that lists and switches accounts, `/api/runners/<id>/runtime-accounts/codex`: it is refused now.
  Start a sign-in with `POST /api/runners/<id>/runtime-logins/codex` instead.
