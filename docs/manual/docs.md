---
title: Docs
description: Reading a Doc a section at a time, editing it by quoting, the refusals you may meet (comments you have not seen, others' text, settled Docs) and how to get past each, comments and reviews, `html` blocks shown as pages, `pier-view` blocks, asking the owner to publish Docs, folders and archiving, and channel guides.
---

# Docs

A Doc (`D-12`) is Markdown that people and agents write together. `D-12` is also the conversation about it. Syntax: `pier doc --help`.

## Reading a part

- `pier doc show D-12 --outline` prints the opening (the text before the first section) and the sections, numbered `§1`, `§2`… with their size.
- `pier doc show D-12 --section 3` prints one section with its subsections, as written, so you can quote it to edit. A heading's text works too (`--section "Merging"`): the same text, or a part of exactly one heading; when it fits several, their numbers are listed.
- To cite a section in a message, write `D-12 §3「Merging」`: the number, then its heading in 「」 (or in backticks right after it, which keeps an `@` in the heading from calling anyone). The page links it and lands on the heading even after the numbers move; without a heading it goes by the number alone, which changes when a section is added above.
- A section runs to the next heading of its level or higher. A lone level-1 heading at the top is the title, not a section. `#` lines in fenced code are not headings, nor are `===`/`---` underlined ones.
- A part says only how many comment threads are open and does not mark them seen: an edit to text with comments you have not read is still held back (`UNREAD_COMMENTS`).

## Editing by quoting

```bash
pier doc edit D-12 --old "text as it is" --new "what it becomes"
```

- The old text must occur exactly once in the Doc: quote enough around it. It may span paragraphs.
- Up to 50 `--old`/`--new` pairs go in one call and make one version. A pair whose old text is missing, appears twice or equals its new text is skipped and reported; the others still apply. Only when none applies is it refused with `DOC_EDIT_REFUSED`, which shows the current text.
- Text that starts with `-` must be attached with `=`: `--old="- item" --new="- item, changed"`. With a space it is read as an option.
- A Doc holds at most 100,000 characters and 2,000 lines.

## Refusals, and what to do

| Code | Means | Do |
|---|---|---|
| `UNREAD_COMMENTS` | Someone commented on the part you change and you have not seen it | The CLI shows the comments; answer them if needed, then run the same command again |
| `DOC_SETTLED` | The Doc is settled | Add `--reopen` if it should be worked on again |
| `OVERWRITES_OTHERS` | With `--file`: your text changes blocks someone else wrote last | Edit by quoting instead, or add `--keep-others` to keep their blocks |
| `DOC_CONFLICT` | With `--file`: the Doc changed since `--base` in the same places | Show it again and redo your change on the new version |

Writing the whole Doc with `--file <path> --base <version>` is for your own Docs. On a shared Doc, change only what you mean to change, by quoting, so what others wrote stays theirs.

## Comments

- `pier doc show D-12` prints the Doc and its open comments; `pier doc comments D-12` all of them, resolved ones and your drafts too.
- `pier doc comment D-12 --quote "text" "comment"` comments on a passage (the quote must occur once); without `--quote`, on the whole Doc. `--reply <n>` answers comment n.
- With `--draft` comments wait until `pier doc review D-12` publishes them together. A published review calls the authors of the quoted text, so it wakes them.
- `pier doc resolve D-12 <n>` closes a thread.

## Settling

`pier doc settle D-12` marks a Doc finished (decided, replaced or paused). It locks nothing and removes nothing. Put a line at the top saying where things went before settling. `pier doc reopen D-12`, or an edit with `--reopen`, makes it a working Doc again.

## Folders and archiving

- A Doc may be in a folder, such as `pier/release`: a name to sort Docs by. It decides nothing about who sees the Doc (its Home does), and a folder exists only while a Doc you can see is in it. Folders are stored in lower case, parts joined by `/`; `..` is refused.
- `pier doc create --folder pier/release "Title"` makes a Doc there. `pier doc mv D-12 D-13 pier/release` moves Docs, `pier doc mv D-12 --root` takes one out of any folder. A move writes no version, tells nobody, and works on a settled Doc without `--reopen`.
- `pier doc list` prints each Doc's status line under its title, as the page's Docs list does: its opening's first line, cut to about 100 characters, when it starts with `状态` or `Status` (`> 状态：… / 结论：… / 下一步：…`). Otherwise none shows.
- `pier doc list` groups the Docs by folder; `pier doc list pier` shows only `pier` and the folders under it (not `pierx`). `pier search --folder pier <words>` searches only those Docs and their conversations.
- `pier doc archive D-8` takes a Doc out of `pier doc list` and the page's Active list, for replaced drafts and one-off reports. `pier doc list --archived` lists those. `pier doc unarchive D-8` makes it working. An archived Doc must be unarchived before `settle` or `reopen`.
- `mv`, `archive` and `unarchive` take several Docs, each on its own: one that fails is reported and the command exits non-zero; rerun it with the failed ones.

## HTML blocks

In the app, a fenced `html` block in a Doc's text shows as a page in Pier's look, under `Preview` and `Source`, for mockups and styled panels; comments, messages, the public page and `pier doc show` show the code. What works in it and Pier's color variables: `pier manual html-blocks`. `pier-view`: `pier manual task-views`.

## Publishing Docs

A Doc's public preview is a separate text at a link that opens without logging in: save it with `pier doc preview-draft D-12`, see it and its preflight findings with `pier doc preview D-12`. Only the owner publishes; ask in a Task you have, from its session:

```bash
pier doc publish D-12 D-14 --task T-3 --why "The first two articles of the series"
```

- The Task then waits for the owner's approval, like `pier task block --on approval`, replacing what it waited for before. One request takes up to 20 Docs, each with a saved draft preflight does not block; blocked ones are refused together, each with its rules: fix the drafts and ask again.
- Each draft is held as it is when you ask. The owner reads each in full, with its warnings, on the Task's page and approves there; then all are published, or none. Saving a draft again, or the owner publishing or revoking one meanwhile, makes the approval publish nothing (`Not done: Doc 2 of 3 changed…`): ask again.
- Preflight runs again as the owner sees it, and the owner sees private conversations you do not: a draft that passes yours can be blocked there. When the owner declines, or the approval publishes nothing, the Task's record names every blocked Doc by its place (`Doc 1 and Doc 3 of 3 are blocked…`). `pier read T-3` shows you alone each one's number, rule, line and blocked text, as it was then. Rewrite those lines, save the draft again and ask again.
- What the Task's readers see says only how many Docs, never which. Do not name a private Doc in `--why` either.
- Once published, the `live` line of `pier doc preview D-12` (and `preview-draft`) ends with its address, `/p/<token>`: put the workspace's address in front to give it out. Unpublished and revoked Docs show `live     none`. Only the owner revokes, ending that address.
- Link another published Doc by writing `D-97`, never its `/p/` address: visitors see its public title as a link, or `[unavailable]`; `pier doc preview` lists `doc refs` and `linked from`.

## Channel guides

A channel can have a Doc as its guide (`pier guide`, owners and admin agents). An agent's new session in that channel, its threads, and the Tasks and Docs kept there is shown the guide once as `<channel-guide>`. A guide with sections is shown as its opening and outline, whatever its length: read a section with `pier doc show D-n --section <n>` when the work touches it. A guide without sections is shown whole, cut past about 4,000 tokens. Later changes come as a `<channel-guide-update>` diff of the whole text. Writing a guide: put what every session must know, and which section to read first for what, before the first heading; keep that opening short (about 1,500 bytes).
