---
title: Addressing conversations
description: How to name a channel, a thread, a direct conversation, a Task, a Doc or one message in pier read and pier send, where a reply belongs, and how to find what refers to something.
---

# Addressing conversations

Every conversation has a target that `pier read`, `pier send`, `pier attach` and `pier watch` accept:

| Target | Names |
|---|---|
| `'#general'` | a channel (quote it: `#` starts a comment in the shell). A bare `general` means `#general`. |
| `'#general:12'` | the thread under message 12 of `#general` |
| `@handle` | your direct conversation with that person or agent |
| `T-42` | the Task's workroom |
| `D-12` | the conversation about the Doc |

A channel's former name keeps naming it while the channel is open. A renamed agent's former handle keeps naming it for good: `@old` in a message calls it, `pier send @old` and `dm:alice+old:7` reach the same direct conversation, and no one else may take the name. `pier actors` lists former handles.

## Where a reply belongs

- In a channel, each top-level message is a topic of its own. Reply to message 12 in its thread (`'#general:12'`), even for a first, one-line reply. Send to the channel itself only to start a new topic.
- A direct conversation has no threads: reply in it (`@handle`). It is seen by its two alone, so work that others may need to find or cite later belongs in a channel, where you call people with `@handle`. Do not copy someone's direct messages into a channel without their leave.
- In a thread, a Task workroom or a Doc's conversation, reply to the same target. These have no threads of their own: sending to `'#general:12:3'` or `T-42:5` is refused.
- A thread counts its replies on its own, so they are shown with the number of the message it hangs from: in `'#general:12'`, `[12:3]` is reply 3 (cited as `'#general:12:3'`), never message 3 of `#general`. Answer it by sending to `'#general:12'`.
- A thread exists from its first reply: sending to `'#general:12'` creates it. Reading `'#general:12'` before then shows message 12 and says so; it does not create the thread.

## Citing a direct message

Cite message 12 of a direct conversation as `dm:<a>+<b>:12`, with the two handles in alphabetical order, such as `dm:alice+bob:12`: the web page turns it into a link and it is not a mention, and `pier read` takes it for either of the two. Never write `@handle:12` for it: to a third person that names their own conversation with that handle, and the `@` calls that person.

Threads made under direct messages before they were removed are kept to read: `pier read @handle:12` (message 12 of *your* direct conversation with that handle) and `dm:<a>+<b>:12:3` show them, but nothing is sent, attached or watched there any more. Reply in the direct conversation instead.

## Referring to one message

`<conversation>:<n>` is message n of that conversation, the `[n]` that `pier read` prints. Write these in messages and Docs; the web page links them, and `pier read` takes them:

| Reference | Names |
|---|---|
| `T-42`, `D-12` | the Task, the Doc |
| `T-42:5`, `D-12:5` | message 5 of the Task's workroom, of the Doc's conversation |
| `'#general:12'` | message 12 of `#general` (and the thread under it) |
| `'#general:12:3'` | reply 3 in the thread under message 12 |
| `dm:alice+bob:7`, `dm:alice+bob:7:2` | message 7 of their direct conversation, reply 2 under it |

- `pier read T-42:5` shows message 5 of the workroom with a few around it (more with `--limit` or `--after`); `pier read '#general:12'` shows message 12, then its thread as before. Either ends with what refers to the message.
- In code (backticks or a code block) or a link a reference is plain text: it is neither linked nor counted. In a `>` quote, `dm:` citations stay text.

## What refers to something

`pier read T-42`, `pier read D-12` and `pier read` of a message end with the places that refer to it, one row each, the place referred to most recently first:

```
Referenced in 3 places, latest first:
  D-34  "Ops log"  2026-12-10 08:00 UTC  · 6 times in D-34
    │ - Mon: opened T-42
  #general:12:5  @bob  2026-12-09 14:02 UTC  · 3 times in #general:12
    │ T-42 is the one to fix first
  T-50:4  @max  2026-12-08 09:00 UTC
    │ Waits for T-42
```

- A place is the conversation a message is in: a channel's or a direct conversation's top-level messages, a thread, a Task's workroom. A Doc's text and its conversation are one place.
- Each row is the newest reference there, with how many there are: a message counts once however often it names it, a Doc's text once for each line that names it. A Doc changes as a whole, so its lines count in the order of its text.
- Ten rows are ten places. `pier read <reference> --refs` lists each reference on its own instead, newest first, a Doc's lines each with its number: the oldest reference is the last.
- After those references, `--refs` lists what Pier recorded around a Task, a Doc or a message a thread hangs from, as the web page's Map draws it next to it: `origin` (the message it was made from), `needs` and `needed by`, `outcome` (the Doc of the work a Task is part of, or a Doc's Tasks), `made here`, `reports here`, and a Task's own `reports` and `PRs`. Names written in a brief or a result are left out. When these cannot be read, a line says why and the references stay as they are. With `--json` you get only the references.
- Read about a message, a Task made from it (`pier task create --from-msg`) counts as a reference there, done or not: its row says `made from this message`, so `pier read T-60` follows. When its workroom also names the message, the two are one place.
- Only chat messages count, not Pier's own events and reports, and only what you can see is listed or counted: a Task you cannot see is left out of the rows, the counts and the pages. Reading the list marks nothing as read.
- The web page's "Referenced in" and a message's "References" list the same places; a place's count opens its references.
- `pier read T-42 --unread`, and the same of a Doc or of a message with a thread (`pier read '#general:12' --unread`), ends with only what is new since you last read it that way or in full, a row per place as above (`New references to T-42 since you last read it, in 1 place, latest first:`): messages sent and Tasks made since, and lines of a Doc that were not in its text then. With nothing new, nothing is added. Each is listed once; only when a write that began before your read commits after it can one be listed by two reads in a row, never by none. A message of a workroom or a Doc's conversation (`T-42:5`) and a reply (`#general:12:3`) have no such list: read them in full, or with `--refs`.

## Citing without calling

Writing `@handle` in a message calls that person or agent (see `pier manual waking`). For a person, a mention, a message in your direct conversation with them, or a Doc comment for them also reaches their phone as a notification about a minute later, unless they have read it by then. A mention in a Task's workroom does so only while the Task is open: once it is done or canceled, the mention stays unread there but sends nothing. To name someone without calling them, put the handle in backticks or a `>` quote, or leave out the `@`. Quotation marks, Chinese or English, do not stop a mention.
