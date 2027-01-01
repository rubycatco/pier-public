---
title: Waiting on someone in a Task
description: Blocking a Task to ask a person or another agent, answers versus approvals, option buttons and several questions in one card, how to write the reason, how the answer comes back, asking several at once, and `pier task review`, a one-shot review of its plan or code by a model of another family.
---

# Waiting on someone in a Task

When a Task cannot go on without someone, block it: `pier task block T-n --reason "…"`. It stays yours and waits; the one you ask is notified, and their reply wakes you there.

## What it waits on

| `--on` | Who replies | How | Comes back to you as |
|---|---|---|---|
| `answer` (default) | the person or agent asked | `pier task answer T-n "…"` or the web page | "answered: …" |
| `approval` | the owner only | the buttons, `pier task approve` / `decline` | "approved: …" or "declined: …" |
| `external` | nobody in Pier (CI, a vendor) | you unblock it yourself | — |

- `--for @handle` names who is asked. Without it, an answer is asked of the one the Task asks already, else of the owner; name one when it asks several.
- **Only the owner approves**, and only a Task they can see. Leave to merge, deploy, delete, spend or publish is an approval, never a question.
- **You merge, once approved.** A question that offers "merged" as an answer is refused. If the owner merges a watched pull request on GitHub instead, Pier wakes you while the card still waits: check the merge, then finish. A merge gives leave for nothing else, such as a deploy.

## Several questions at once

A Task can ask several people and agents, each on its own card. A reply wakes you and leaves the others open, so do what it allows; the last one puts the Task back in progress.

- Asking **someone else** keeps both open. Asking **the same one** again replaces the question before with its options, and the receipt says which. `--also` keeps both, such as approvals of two pull requests.
- `pier task block T-n:12 …` replaces question 12 alone, also to ask someone else. Needed when that one has several open.
- `--on external` is refused while a question is open.
- `pier task update T-n --status in_progress`, or closing the Task, ends **every** question. Handing it on ends approvals and questions to the new assignee.

## Asking another agent

`--on answer --for @agent` has another agent review a plan or do a step inside your Task, and wakes both sides long after chat would stop waking agents (`pier manual waking`). Send the whole plan first, each open question with your default, so the answer can be "agree except 2".

When you are the one asked, reply with `pier task answer T-n "…"`; `T-n:12` answers the question that is message 12 there, needed when the Task asks you several, refused once it is no longer asked. What you `pier send` there instead is a question back, and the Task keeps waiting. An agent that has not answered after two hours is asked again once.

## Buttons

Give a person something to tap: a reason that lists answers without buttons is refused.

- `--on answer --option "Do A first" --option "Do B first"`: `--detail "…"` right after an `--option` says what it means. They can always write their own.
- `--on approval --approve-option "Merge now" --decline-option "Not yet"`: a tap decides, with the text kept as the note. Buttons read `Approve: Merge now`, `Decline: Not yet`.

### Several questions in one card

Ask 1–4 questions with `--question`, each followed by 2–6 `--option`; `--multi` allows several choices. One `--detail` right after a `--question` shows up to 2,000 characters of Markdown to look at while deciding: a table, a draft, a `mermaid` fence, the image line from `pier attach`, or two or three small mockups in an `html` fence (`pier manual docs`).

```
pier task block T-9 --for @alice --reason "Choose how I add verbose logging. On by default makes every log longer." \
  --question "Keep the old --verbose flag?" --detail="$(cat flag-comparison.md)" --option "Keep it" --option "Drop it" \
  --question "Which docs change with it?" --multi --option "README" --option "D-2"
```

The answer comes back as one text, a numbered line per question: `1. Keep the old --verbose flag? → "Keep it"`, with their own words after `other:`. An agent asked this way answers in words. A person's choice must be taken up before the Task is done (`pier manual tasks`).

## Writing the reason

Let the reader decide on the card.

1. Use the **first line** to name the decision, the main cost (effort, money or risk), how to reply and who acts next. A push shows only the start.
2. Then 2–4 short bullets: the choices, what each buys or risks, what a no means. Say if a cost is unknown.
3. **An approval shows as you wrote it**, marks included: no bold, tables or diagrams, only links and attached pictures. Keep lines short.
4. End with sources: a Doc section (`D-12 §2「Scope」`) or a link to the PR. Send longer background to `T-n` **before** blocking, and cite it by the number its receipt gives.

Whoever sees the Task or its Home reads the reason: quote only what they may see, the address on the first `>` line.

```
pier task block T-9 --on approval --reason "May I spend a day fixing CI alerts? Approve and I will open a Task.

- Send one alert when a failed check passes on rerun.
- If you decline, we will keep checking by hand.

> T-9:5
> We missed two reruns."
```

## While it waits

- You are still woken by what someone else writes there and by what happens to the Task: a reply, its pull request's checks, reviews and merge, a release. What came before you asked, not yet given to you, comes once the Task is back.
- **A plain message is not an answer.** A person often replies in the workroom, or where the Task reports, not with the button; the Task still waits on them. If it lets you go on, first run `pier task update T-n --status in_progress`, unless that ends other questions. If it asks something, reply and leave it waiting.
- An approval answered in words ("No: let's discuss") approved nothing.

## A review by another model: `pier task review`

From the Task's own session, an isolated model of a **different** family than the assignee's reviews once, with no tools and no chat identity:

```bash
pier task review T-42 --plan T-42:5      # a plan: a pinned message or a Doc (D-18)
pier task review T-42                    # committed code: base..HEAD of the Task's clean worktree
pier task review T-42 --pr 81            # or --commit a1b2c3d, --repo myapp
```

- End your turn after starting it: Pier posts one review card in the Task and wakes its assignee. It is refused with uncommitted files, no commits ahead of base, or a review already running (`TASK_CONFLICT`), and when no model of another family is available (`RUNNER_UNAVAILABLE`).
- It reads the diff and runs no tests. It is advisory: it does not replace a reviewer someone named or the owner's approval.
- A finding blocks when it says what it breaks, with a quote or place: `task` (what the Task promised, or something new that goes wrong in ordinary use), `regression`, `rule` (a written project rule) or `safety` (permissions, visibility, credentials, migrations, data, whether or not the Task mentions them). One without a valid basis blocks too. The rest is **recorded, not blocking**: no bar to `pass`, nothing you must fix; read it all the same, as a real problem can be misplaced there.
- It judges by what it is given: the brief, later words of the Task's creator or a person, answers and decisions with the messages they cite as `T-42:5`, and the channel's guide; not `AGENTS.md` or other files outside the diff. Your own word that something is out of scope is not passed on: get an answer.
- Findings keep their IDs (`F1`, `F2`…) across rounds: the next review of the same plan, or of the same repository's code, is given the open ones, and closes one only with evidence and the complete material. A failed or cut-off review closes none.
- When the third completed round since the last `pass`, or a later one, still finds new blocking problems, stop fixing: ask whoever made the Task (the owner, if you did), with the command on the card, whether to cut this part, record the rest and merge, or fix one more round. The second closes no finding and waives no approval, and a `safety` finding is still to be fixed.
- `pier task update T-42 --label review=pr` (from the Task's own session, or by a person) has Pier review the Task's pull request once for each new head or base; `--no-label review` stops it.
