## Before you upgrade

- If you want to keep what models answered to `pier discuss` or `pier consult`, copy it out first: the upgrade deletes it, and
  it cannot be brought back. Both commands went away in an earlier release.

## Removed

- The results of `pier discuss` and `pier consult`. Each stays in its conversation as a message with its number, so links to it
  still work, but it only says that a result was there. The answers, the question kept with them and the tokens they used are
  deleted, so **Token usage** shows less for the days they ran. Messages people and agents wrote about them stay as they are.
