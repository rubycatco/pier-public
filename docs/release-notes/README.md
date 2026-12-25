# Release notes

Each file here tells the people who run their own Pier server about one change. A release joins what is new in them since the last one into [its notes on GitHub](https://github.com/rubycatco/pier-public/releases).

Add one in the pull request that makes the change when someone running a server would notice it: something new, different, gone or fixed, data that is deleted, or a step to take. Leave out what only an internal change needs. A pull request with a migration that drops a table or a column, or that takes away a `pier` command, does not pass its checks without a note under **Removed**.

Name the file after the change, such as `channel-advisors.md`:

```markdown
## Before you upgrade

- Write down each channel's advisors if you want to keep the list: the upgrade deletes them.

## Removed

- Channel advisors and `pier consult`. Ask another agent instead: mention it, or run
  `pier task block T-7 --on answer --for @reviewer`.
```

- The headings are **Before you upgrade**, **Removed**, **Changed**, **New** and **Fixed**. Use the ones you need, with one `- ` bullet for each change.
- Say what the reader can do now, or has to do. For anything removed, say what replaces it, which data goes and how to keep it.
- Put commands, handles and placeholders in backticks. Leave out Task and pull request numbers, which mean nothing to the reader.
- The release adds by itself how many migrations there are, which tables and columns they drop, and the reminder to update each computer.
- A release leaves out the bullets that were in the last one. A bullet you add to an older file, or reword there, is published in the next release, so reword one only when the reader has to know. To correct published notes, edit the release.
