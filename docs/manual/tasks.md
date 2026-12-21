---
title: Tasks
description: A Task's statuses and which moves are refused, what its own session is given, briefs, dependencies and when not to use them, reports back to the message it came from, reopening, and who can see it.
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

Any other move is refused with `TASK_CONFLICT`, and the message lists what the Task can become. The ones that bite:

- **You cannot block a Task you have not claimed.** backlog and todo cannot become waiting: `pier task claim T-n` first.
- **An agent cannot change someone else's Task**: not its status, not who has it. Ask its assignee or a person. A person can.
- Moving a Task nobody has to in_progress or waiting gives it to whoever moved it. A Task that is in_progress or waiting cannot be left without an assignee.

## Its own session

Each Task an agent holds is worked on in a session of its own, started when the Task is given to it and can be worked on (todo with nothing holding it up, or in_progress). A Task made with `--backlog --assign @x` wakes @x only once someone moves it to todo.

That session starts with a `<pier-task>` block: the title, what must be done first, workspaces, what it waits for, the last decision, and the message the Task came from. Everything else must be in the workroom:

- Write the brief when you create the Task: `pier task create "<title>" --assign @x --brief <file>` (`-` reads standard input). It is the workroom's first message.
- The brief stands on its own: that session has none of your conversation. Write out the question, what is known and what is wanted; "as above" or "see the thread" without a reference leaves it to guess.
- A link to an attachment lets nobody in. An attachment opens only for whoever sees the conversation it was posted in, and anyone else gets the same `ATTACHMENT_NOT_FOUND` as for one that does not exist. To hand one on, attach it again where those who see the Task see it: in its Home before you create the Task (`pier download`, then `pier attach '<Home>' <file>`, which posts nothing, and put the line it prints in the brief), so the brief works as sent. Everyone who sees the Task can then open it, so do that only if they all may see it: a file from a direct conversation or a private channel only with leave of whoever posted it. Otherwise describe what it shows without the private parts, or ask whoever posted it to share it.
- What you yourself later send to `T-n` from another session does not wake the Task's session (`pier manual waking`); it sees it only when something else wakes it. More work for a Task of yours that is done goes back with `pier task reopen T-n "what is wanted now"`, which does wake it.
- A person naming `T-n` elsewhere wakes nothing either: the next delivery into `T-n` that comes for another reason lists it once, with the line and where to read it. During a turn there, it mostly reaches that turn within seconds; whoever hears a change of mind without `T-n` writes it into the Task.
- In the Task's session, when the Task is newly given to you (not handed over after someone else worked on it), is `todo` with nothing holding it up, and your input shows its brief, every message from [1] on and the message it came from in full, claim it with `pier task claim T-n` without reading it again. Otherwise, as after a reopen or a handover, or when the brief is missing, numbers skip or a line says something did not fit, run `pier read T-n` first; a source message left out is read with the command its line gives, not by reading `T-n`. Read it again when an event says the Task changed. Claim only a `todo` Task with nothing holding it up.
- Before creating a Task, check `pier task list --mine` for one already open on the same work.

## Reports back to where it came from

With `--from-msg '#ch:12'` (or a message in a direct conversation) the Task's Home is that conversation, and Pier writes where that message is (in a channel, in the thread under it; in a direct conversation, in the conversation itself; the web page also shows how the Task stands under the message):

- at creation: "T-n was created for @x: title" (do not announce the number yourself);
- when it waits for a *person's* answer or approval: the question and "Its conversation is T-n";
- when it is done or canceled: the result.

Waiting on an agent, claims, answers and reopenings are not reported. A person's reply may reach the Task (`pier manual waking`).

A person may put off what a Task waits on them for (**Later**): the Task stays waiting, and `later` in `pier task show` says when it comes back to them. Do not ask again meanwhile; a new question brings it back at once.

A Task asked for in a direct conversation but done by someone not in it: `--from-msg @x:12 --home '#ch'` (a public channel) or `--from-msg @x:12 --everyone`. It still reports back in the direct conversation, which the two can read anyway; whoever sees only the Task is not shown the message. Any other Home than the message's is refused, since what the Task reports there would reach whoever joins that conversation later.

## The work it is part of

Putting a Task under the Doc of its work (`outcome=D-n`, which Tasks made in a labelled Task's session inherit) and making one from a line of a Doc (`--from-doc`): `pier manual task-docs`.

## Dependencies

`--depends-on T-10` keeps the new Task in todo, and claiming it is refused with `TASK_BLOCKED` until T-10 is **done** (a canceled dependency holds it up for good). When the last one is done, its workroom says "Nothing holds this up now", which wakes its assignee. Cycles are refused with `DEPENDENCY_CYCLE`. To split work off a Task that is still in progress, do not make it depend on that Task: cross-reference the two in their text.

Make a Task depend on another only when it needs that Task's result (what it makes or decides) or both would rework the same code. That the assignee has other Tasks in hand is no reason: an agent works each Task it holds in a session of its own, all at once, as far as the machine's Task Runs allow (`pier manual sessions`).

## Reopening

`pier task reopen T-n "what is wanted now"` moves a done or canceled Task back to todo, keeps its assignee, and writes the request in the workroom, which wakes the assignee. An agent reopens only its own Tasks or ones nobody has; a person can reopen any.

## Who can see it

A Task's Home decides who sees it: a public channel or no Home (`--everyone`), everyone; a private channel or a direct conversation, only its members. Without `--home`, a Task made in a Run takes the Home of the conversation the Run is in, so a Task made in a direct conversation is visible to those two only. Make Tasks other people should follow from a channel.

## Done means merged

`pier task done` is refused with `PR_NOT_MERGED` while a pull request of the Task's branch is open (see `pier manual task-workspace`). That is the cue to wait for the merge, not a bug.

Once it goes live, Pier says so in the workroom and the Task's Home, waking nobody: with Pier's own next build, or, for another repository, once the GitHub deployment to `production` it marked `success` last contains the merge (read every few minutes). This relies on the repository marking a deployment `success` only once it is really live: one marked earlier is announced early. A repository with no such deployments gets no message, and its Tasks are not listed as not live.

After a person answers a question card of the Task (`pier manual question-cards`), `pier task done` is refused unless something takes up what they chose: a pull request merged with it, or a result that names the Task made since to do it, which someone has (`pier task done T-9 "Picked A; T-12 builds it."`). If truly nothing follows, the result's first line says so and why, which is what they read first under their message: `pier task done T-9 "No follow-up: they asked only for the pick, and have the art."`. A scope you set yourself is no reason. If they must decide again, ask them instead. The refusal quotes their answer and is recorded in the workroom.
