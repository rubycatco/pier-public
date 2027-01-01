## Before you upgrade

- If you use **Saved**, copy what you still need from that page: the upgrade deletes the list, for good.
- Stop the old server before the new version changes the database. An earlier version still at work then fails to record
  and to show what turns used. If it keeps the tables busy for 30 seconds, the change fails with `55P03` and leaves the
  database as it was: stop the old server and start the new one again.

## Removed

- **Saved**: the page, **Save** in a message's ⋯ menu, the shortcut `G S`, the HTTP API under `/api/saved`, and the list
  of what you had saved. The messages themselves stay. To keep a message at hand, choose **Copy reference** in its ⋯ menu
  and paste that into a Doc.
- The start time kept beside what each finished turn used, which was there for **Day recap** alone. What each turn used
  and when it ended stays, so **Token usage** shows the same numbers. The records of the last seven days of how agents
  were woken still say when a turn started.
