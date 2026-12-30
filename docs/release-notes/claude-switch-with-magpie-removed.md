## Removed

- **Switch account** and **All accounts** for Claude Code on the computer's **Account limits** page. If you used
  magpie to switch Claude accounts, update the daemon and sign in to each account once with Claude Code in a folder
  of its own. Under **Computers** → **Account limits**, open **How to use another Claude account here** for the
  command. Choose a default there or choose accounts in each agent's settings. Pier leaves magpie and its saved
  sign-ins alone. If you did not use magpie to switch Claude accounts, no action is needed.
- Listing and switching accounts over the HTTP API, `/api/runners/<id>/runtime-accounts/<runtime>`: it is refused now.
  `GET /api/runners` lists each computer's Claude accounts under `claude_accounts`. Choose a default with
  `PATCH /api/runners/<id>`, or an agent's accounts with `PATCH /api/agents/<handle>`.
