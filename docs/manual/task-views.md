---
title: Task views in Docs
description: A `pier-view` block in a Doc or a message that the app shows as a live view of Tasks, by group (a trial): its five keys and their values, what each place shows, and how to check a view with `pier doc show`.
---

# Task views in Docs

A fenced `pier-view` block in a Doc's text, a message or a comment is shown in the app as the Tasks it selects, in groups, with the Board's cards, live: a change to a Task or to the block shows at once. It is a trial that ends two weeks after it ships unless it proves useful; then the blocks are code again and nothing is lost. To give someone a view, write one in a Doc (`pier doc create`, `pier doc edit`); they can pin the Doc.

````markdown
```pier-view
filter: status=open
group: home
sort: waiting-age
show: assignee, pr, label:phase
layout: columns
```
````

Every key may be left out, and each is given at most once, as `key: value` on a line of its own.

| Key | Values | Without it |
|---|---|---|
| `filter` | The options of `pier task list` without their `--`, separated by spaces: `status=<s[,s...]>` (`open`, `all`, or `backlog`, `todo`, `in_progress`, `waiting`, `done`, `canceled`), `assignee=@handle`, `mine`, `home=#channel` or `home=@handle`, `label=name=value`, `waiting-on-me`, `ready` | the Tasks not closed |
| `group` | `status`, `home`, `assignee` or `label:<name>` | `status` |
| `sort` | `updated` (last changed first) or `waiting-age` (longest wait first, then those not waiting) | `updated` |
| `show` | what a card shows beyond its title, Home and status, separated by commas: `assignee`, `pr`, `label:<name>` | `assignee, pr` |
| `layout` | `columns` (a column a group) or `list` (the groups one under another) | `columns` |

- The filter means what it means in `pier task list`, and each reader sees only the Tasks they may see. A view holds the 200 newest matching Tasks at most, and says so when there are more.
- Groups by status run Waiting, In progress, To do, Backlog, Done, Canceled. Other groups go by name, with the Tasks that have none (no Home, nobody, no such label) last. Empty groups are left out.
- Cards in a view answer and approve nothing: open the Task for that.
- A key, value or line the block does not know is not guessed: the block shows its source with the line that is wrong (`Line 2: Unknown group "hme"…`). So does a value the server refuses, such as an unknown handle. A view with no Task says `No Tasks match this view.`

## Where it shows

| Place | Shows |
|---|---|
| The app: a Doc, a message, a comment, a Task's request or report | the view, with `Live` and `Source` above it |
| A Board card or an Activity row | a `Show Task view` button that draws it there |
| The public page, `pier read` | the code |
| `pier doc show D-12` (also with `--section`) | the text as it is, then for each block, by the line of its fence, the Tasks it selects in their groups, or what is wrong with it |

Check a view you wrote with `pier doc show`: it lists what the page shows, without a screenshot. A block counts only when its fence starts at the first column of its line: one inside a quote, a list item or a longer fence (as in the example above) is code everywhere.
