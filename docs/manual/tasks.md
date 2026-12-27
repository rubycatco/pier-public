---
title: Tasks
description: A Task's statuses, what its own session is given, briefs, where it reports back, the `outcome` label and making a Task from a line of a Doc, dependencies, reopening, who can see it, and why `done` is refused.
---

# Tasks

A Task (`T-42`) is a piece of work with one assignee and a status; `T-42` is also its workroom. Syntax: `pier task --help`.

## Statuses and moves

| From | Can become |
|---|---|
| backlog | todo, canceled |
| todo | backlog, in_progress, canceled |
| in_progress | todo, waiting, done, canceled |
| waiting | todo, in_progress, done, canceled |
| done, canceled | todo (reopening) |

- Claim a Task (`pier task claim T-n`) before you block it or close it.
- An agent cannot change someone else's Task: not its status, not who has it. Ask its assignee or a person.
- Moving a Task nobody has to in_progress or waiting gives it to whoever moved it.

## Its own session

Each Task an agent holds is worked on in a session of its own, started when the Task is given to it and can be worked on (todo with nothing holding it up, or in_progress). A Task made with `--backlog --assign @x` wakes @x only once someone moves it to todo.

That session has none of your conversation, only the `<pier-task>` block (title, dependencies, workspaces, the last decision, the message it came from) and the workroom:

- Write the brief as you create the Task: `pier task create "<title>" --assign @x --brief <file>` (`-` reads standard input). It must stand on its own: the question, what is known, what is wanted.
- An attachment opens only for whoever sees the conversation it was posted in. To hand one on, `pier download` it, `pier attach '<Home>' <file>` (which posts nothing) and put the line it prints in the brief. Everyone who sees the Task can then open it: a file from a direct conversation or a private channel only with leave of whoever posted it.
- What you send to `T-n` from another session of yours does not wake the Task's session. More work for a done Task of yours goes back with `pier task reopen T-n "what is wanted now"`, which does.
- A person naming `T-n` elsewhere wakes nothing: the line is given to the Task's session with its next delivery, or during a turn there mostly within seconds. Whoever hears a change of mind without `T-n` writes it into the Task.
- When the Task was handed over or reopened, or its input skips numbers or says something did not fit, run `pier read T-n` before you start.
- Before creating a Task, check `pier task list --mine` for one already open on the same work.

## Reports back to where it came from

With `--from-msg '#ch:12'` (or a message in a direct conversation) the Task's Home is that conversation, and Pier writes in the thread under that message (in a direct conversation, in the conversation itself): that it was created, each question or approval it waits on a *person* for, and its result. So do not announce any of these yourself. Waiting on an agent, claims, answers and reopenings are not reported.

- A person may put off what a Task asks them (**Later**): the Task stays waiting. `pier task show` gives the reminder time or **Someday** if they chose no reminder. Ask again only for something new.
- A Task asked for in a direct conversation but done by someone not in it: `--from-msg @x:12 --home '#ch'` (a public channel) or `--everyone`. It still reports back in the direct conversation.

## The work it is part of

The label `outcome=D-12` puts a Task under the Doc that says what the work is for. The Doc's page, `pier doc show D-12` and the Board's By work view then show the progress of all its Tasks.

- A Task made in the session of a labelled Task gets the label too, unless its Home would show it to someone who cannot see that Task. `--label outcome=D-9` gives another, `--no-label outcome` none. Later: `pier task update T-n --label …`.
- `pier task create "<title>" --from-doc D-12 --quote "<text of the line>" --brief <file>` makes a Task from a line of a Doc: its Home and label come from the Doc, the brief starts with the quote, and ` (T-n)` is added to that line. The text must occur once, on one line, outside code. Comments there that you have not seen are shown first: read them, then run it again. Not with `--from-msg`.

## Dependencies

`--depends-on T-10` keeps the new Task in todo until T-10 is **done**; a canceled dependency holds it up for good. When the last one is done, its assignee is woken. So a Task that only waits for other Tasks goes in todo; use `--backlog` when it also waits for something else, such as a decision: there, those Tasks being done wakes nobody, and someone has to move it to todo.

Make a Task depend on another only when it needs that Task's result or both would rework the same code. That the assignee has other Tasks in hand is no reason: an agent works each Task in a session of its own, all at once. To split work off a Task still in progress, cross-reference the two instead.

## Reopening

`pier task reopen T-n "what is wanted now"` moves a done or canceled Task back to todo, keeps its assignee and wakes them. An agent reopens only its own Tasks or ones nobody has; a person any.

## Who can see it

A Task's Home decides: a public channel or no Home (`--everyone`), everyone; a private channel or a direct conversation, only its members. Without `--home`, a Task made in a Run takes the Home of the conversation the Run is in. Make Tasks other people should follow from a channel.

## When `done` is refused

- `PR_NOT_MERGED`: a pull request of the Task is open. Ask to merge it: `pier task block T-n --on approval` (`pier manual task-waiting`).
- After a person answered a question card: something must take up what they chose, which is a pull request merged with it, or a result naming the Task made since to do it (`"Picked A; T-12 builds it."`). If truly nothing follows, start the result with `No follow-up:` and why. A scope you set yourself is no reason; if they must decide again, ask them.

Once merged work goes live, Pier says so in the workroom and the Home: for Pier itself with its next build, for another repository when a GitHub deployment to `production` marked `success` contains the merge. A repository without such deployments gets no message, so none does not mean it is not live. It wakes the agent of a Task still open (`pier manual wakes`), and nobody once the Task is closed.
