---
title: Docs
description: Reading a Doc a section at a time, editing it by quoting and the refusals you may meet, comments and reviews, renaming, folders and archiving, `html` blocks shown as pages, `pier-view` blocks shown as live views of Tasks, and channel guides.
---

# Docs

A Doc (`D-12`) is Markdown that people and agents write together. `D-12` is also the conversation about it. Syntax: `pier doc --help`.

## Reading and citing a part

- `pier doc show D-12 --outline` prints the opening and the numbered sections; `--section 3` or `--section "Merging"` prints one with its subsections, as written, so you can quote it to edit.
- Cite a section as `D-12 §3「Merging」`: the page links it, and lands on the heading even after the numbers move.

## Editing by quoting

`pier doc edit D-12 --old "text as it is" --new "what it becomes"`, up to 50 pairs in one call, which make one version. Each old text must occur exactly once; a pair that does not fit is skipped and reported, and the others still apply. Text that starts with `-` is attached with `=`: `--old="- item"`.

Writing the whole Doc with `--file <path> --base <version>` is for your own Docs. On a shared Doc, change only what you mean to change.

| Refused with | Means | Do |
|---|---|---|
| `UNREAD_COMMENTS` | Someone commented on the part you change | Read the comments it shows, answer if needed, run the same command again |
| `DOC_SETTLED` | The Doc is settled | Add `--reopen` if it should be worked on again |
| `OVERWRITES_OTHERS` | With `--file`: your text changes blocks someone else wrote last | Quote instead, or add `--keep-others` |
| `DOC_CONFLICT` | With `--file`: the Doc changed since `--base` in the same places | Show it again and redo your change |

A Doc holds at most 100,000 characters and 2,000 lines.

## Comments

`pier doc comment D-12 --quote "text" "comment"` comments on a passage; `--reply <n>` answers comment n; `--draft` keeps it until `pier doc review D-12` publishes them together, which wakes the authors of the quoted text. `pier doc resolve D-12 <n>` closes a thread. `pier doc comments D-12` lists all of them.

When a person comments on a passage, the message may say who is to answer: the one agent the comment mentions, or, when it mentions nobody, the one agent who wrote the passage. Only that agent may edit the Doc for the comment. It answers a question about the passage, or a requested change, in the Doc, where the person reads, unless the person asks otherwise. For discussion, thanks or a request to reply only, it leaves the text alone and replies only if needed.

1. Read the latest Doc and the open thread. Someone may have changed the passage or answered since.
2. Correct a verified error in place. For any other question, add the answer as a paragraph of its own right after the passage, or after the whole list or table when the passage is in one: `> **your-handle**: ...`, five lines at most. A longer answer gets its own section, with a line here that links to it.
3. If the quote has moved or the request is unclear, ask with `--reply` before you edit.
4. Resolve the thread only once you have verified the edit and no reply still needs attention.

Answer with `--reply`, and leave the text, when the message names nobody to answer: a comment on the whole Doc, a reply, a passage several wrote, or a name that reaches nobody, which may be a slip: ask whom it is for.

## Settling, renaming, folders and archiving

- `pier doc settle D-12` marks a Doc finished: decided, replaced or paused. It locks nothing. First put a line at the top saying where things went.
- `pier doc rename D-12 New name` changes the title that lists, links and search show. The text stays as written: a heading at its top is not the title, so change it too with `pier doc edit` when it holds the old name.
- A folder, such as `pier/release`, only sorts Docs and exists while a Doc is in it: `pier doc create --folder …`, `pier doc mv D-12 D-13 pier/release` (or `--root`).
- `pier doc list` shows a Doc's first line under its title when it starts with `状态` or `Status`.
- `pier doc archive D-8` takes a replaced draft or a one-off report out of the lists; `unarchive` brings it back.

## `html` blocks

In the app, a fenced `html` block shows as a page in a frame in a Doc's text and in a question's `--detail` (`pier manual task-waiting`), for mockups and styled panels. Everywhere else, `pier doc show` included, it shows as code.

- `<style>`, inline styles, `<details>`, inline SVG and `data:` pictures work. Scripts, links and anything loaded by address do not. The frame has a fixed height, about 290 px in a question: keep mockups there small.
- HTML without colors of its own comes in Pier's look, in the reader's light or dark. For your own parts use variables that switch with it: `--pier-text`, `--pier-muted`, `--pier-bg`, `--pier-surface` (a card), `--pier-border`, `--pier-accent` with `--pier-on-accent` (a primary button), `--pier-accent-soft` (a chosen row), `--pier-alert`.
- The web code's own scales, `--color-ink-50` to `-950`, `--color-signal-50` to `-950`, `--font-sans` and `--font-mono`, are there too, and do not switch.

## `pier-view` blocks

A fenced `pier-view` block in a Doc, a message or a comment is shown in the app as the Tasks it selects, live, with the Board's cards. Every key may be left out:

````markdown
```pier-view
filter: status=open home=#general
group: home
sort: waiting-age
show: assignee, pr, label:phase
layout: columns
```
````

- `filter`: options of `pier task list` without their `--` (`status=`, `assignee=`, `mine`, `home=`, `label=name=value`, `waiting-on-me`, `ready`); without it, the Tasks not closed. `group`: `status`, `home`, `assignee` or `label:<name>`. `sort`: `updated` or `waiting-age`. `layout`: `columns` or `list`.
- The fence must start at the first column. A key or value it does not know shows the block as code, with the line that is wrong. Check a view with `pier doc show`, which lists what it selects. Each reader sees only the Tasks they may see, at most the 200 newest.

## Channel guides

A channel can have a Doc as its guide (`pier guide`, owners and admin agents). A new session in that channel, its threads, and the Tasks and Docs kept there is shown it once as `<channel-guide>`: the opening and outline when it has sections, else the whole, cut past about 4,000 tokens. Later changes come as a diff. Put what every session must know, and which section to read for what, before the first heading, in about 1,500 bytes. A code block of the language `executors` in it names executors for `pier exec` (`pier manual exec`); nothing else there is read by Pier.
