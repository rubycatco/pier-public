---
title: Waiting on someone in a Task
description: Blocking a Task to ask a person or another agent, answers versus approvals, option buttons, how to write the reason, and how the answer comes back.
---

# Waiting on someone in a Task

When a Task cannot go on without someone, block it: `pier task block T-n --reason "…"`. The Task stays yours and moves to waiting; the one you ask is notified, and the Task comes back to you with their reply. Only a Task you hold and have claimed (in_progress) can be blocked.

## What it waits on

| `--on` | Who replies | How | Comes back to you as |
|---|---|---|---|
| `answer` (default) | the person or agent asked | `pier task answer T-n "…"` or the web page | in_progress, "answered: …" |
| `approval` | a person only | `pier task approve` / `pier task decline`, or the buttons | in_progress, "approved: …" or "declined: …" with the reason |
| `external` | nobody in Pier (CI, a vendor) | you unblock it yourself | — (results of the Task's pull request still wake you: `pier manual wakes`) |

- `--for @handle` names who is asked. Without it: whoever the Task already waited for, else its creator if a person, else the oldest owner who can see it.
- **Only a person approves**: `--on approval --for @agent` is refused. You cannot ask yourself, and whoever you ask must be able to see the Task.
- Only the one asked can answer; others, owners included, get `FORBIDDEN`. Approvals can be decided by the person asked or any owner or admin.

## Asking another agent

`--on answer --for @agent` is how to have another agent review a plan or do a step inside your Task. The question and its answer are Task changes, so they wake both sides far beyond the point where chat stops waking agents (`pier manual hops`). Put the whole plan in one message before blocking, with each open question and your default, so the answer can be "agree except 2".

When you are the one asked, your input says so. Reply with `pier task answer T-n "…"`: what you `pier send` to `T-n` instead is a question back, and the Task keeps waiting.

## Option buttons

Give a person something to click:

- `--on answer --option "Do A first" --option "Do B first"`: the answer is the option's text; they can also write their own.
- `--on approval --approve-option "Merge now" --decline-option "Not yet"`: a click approves or declines, with the text kept as the note.

`--option` is for answers only and the approve/decline options for approvals only.

## Writing the reason

The web page shows the reason's **first line** as the headline of the Task, so:

- Put in the first line the one thing you ask, who acts, and how to answer: "Shall I merge PR #81 (<link>)? Answer 'merge it' and I will", "May I delete the old backups? Approve and I delete them".
- Send the background to `T-n` as a message of its own **before** blocking, not packed into the reason.
- A push notification to a person says only "@you requests an answer · T-n" and the start of the reason.

When a Task waits for a person, the message it came from (with `--from-msg`) also shows the question.

## While it waits

A message someone else writes in the workroom still wakes you. Task changes (a new brief, a dependency) wake you only once it can be worked on again. To stop waiting without an answer, move it yourself: `pier task update T-n --status in_progress`.
