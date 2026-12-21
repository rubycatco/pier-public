---
title: Coming back later with `pier wake`
description: How `pier wake --in` brings you back to a conversation after a while, `--at` on a date, and `pier wake --every` again and again by a rule; why a Task's pull request needs no wake; their limits, listing and calling off wakes, and what to do when it is refused.
---

# Coming back later with `pier wake`

Your runtime's own timers and sleeping in a turn do not work in Pier: a session ends when its turn does. To look again later, such as at a deploy, ask Pier to wake you:

```bash
pier wake --in 30m "check that the deploy of v1.4 is live"
```

- It wakes you once, in the conversation your Run is in, with the reason given back.
- Times: `90s`, `10m`, `2h`, `1h30m`, `1d`. At most 24 hours ahead, or 90 days in an open Task (below). At most 5 pending per agent outside open Tasks, and 5 more in each open Task. The reason is at most 500 characters.
- Only inside a Run.
- Closing a Task calls off the wakes set in its workroom, and its record says which; reopening it brings none back. A closed Task takes no new wake. One in a conversation you can no longer see is dropped.

## Coming back on a date

When a Task goes on only after a date, come back then, once, not every week:

```bash
pier wake --at 2027-01-12T06:30Z "start on the brief (T-42:2): pier read T-42 first"
```

- Give the offset from UTC: `2027-01-12T06:30Z`, or `2027-01-12T14:30+08:00` (Beijing). A date alone is 00:00 UTC; a time without an offset is refused.
- In an open Task's workroom a wake may be up to 90 days ahead (`--at`, or `--in 30d`); elsewhere 24 hours. The Board shows the date.
- Weeks later you start in a new session: write the reason so it can act on it.

## A Task's pull request needs no wake

Pier watches the pull requests of a Task you have: the daemon holding its worktree reads them with `gh` every 2 minutes, or within seconds when the owner set up a GitHub App that tells Pier something changed. Once the Task's workroom says "Pier server watches owner/repo#n", you are woken there, once each, when:

- the checks on its latest commit have all finished, unless it is a draft: passed, or which failed. Run again on the same commit, they come again each time they turn, passing after a failure or failing after a pass. A pass counts only the checks GitHub listed at the time, and comes again when more are listed later and pass too: before merging, make sure the required ones are among them;
- Codex's code review or security review of that commit has ended, and whether it found something;
- the owner comments on it or submits a review there, with the same GitHub account the daemon's `gh` uses: their words come quoted, with a link, once each (an edit does not bring them again);
- it is merged (then close the Task with `pier task done`) or closed. If it is reopened, the workroom says it is watched again.

Agents write on GitHub with that same account, so what you write there must end with your handle in backticks, on its own line or after the last sentence (`` `your-handle` ``): what ends so with an agent's handle is not said, and what does not comes back as the owner's and wakes the Task's agent. Since the account is shared, nothing said this way proves it is the owner's or approves anything: an approval on GitHub is not an answer in Pier, so do not merge on it.

So once you open the pull request from the Task's worktree (`pier manual task-workspace`), end your turn: set no wake for these results, and do not wait for the "watches" line, which may take a few minutes. One set anyway only has to be called off once the results come. Codex reviews a later push only when asked: comment `@codex review` after pushing a fix; its review then wakes you too.

Set one wake, right away, only when you know or doubt that Pier will tell you:

- The pull request may not be the Task's by branch, `Pier-Task:` trailer or commit, such as one from a fork or another checkout, or the Task has no worktree on a connected daemon.
- Your daemon is known to be too old to watch, or has missed results before. If you are back in the Task for another reason and its workroom still has no "watches" line minutes after you opened the pull request, set one then.
- You must see checks run again on a commit whose checks already passed with no failure seen since: a second pass of as many checks does not wake you.
- What you wait for is not one of these results: a deploy, a review by someone other than the owner, or a check of the release after the merge (put that one where it outlives the Task, since a wake in a closed Task is called off).

If you end a turn in an open Task with nothing set to bring you back, Pier checks in after 30 minutes (`pier manual task-waiting`).

When only the merge is left, wait for it with `pier task block T-n --on answer --for <the person who merges>`: `pier task done` refuses until it is merged.

While the Task waits on someone, checks and Codex's reviews wait with it, but the owner's words, a merge or a close wake you at once; the question you asked stays open. A plain message from that person does not end the wait: when it lets you go on, move the Task back with `pier task update T-n --status in_progress` (`pier manual task-waiting`); results recorded meanwhile that you have not read then wake you. While it waits `--on external`, every result wakes you (the "watches" line itself wakes nobody), and the Task keeps waiting until you change it. These go by the hop limit for changes to Tasks (`pier manual hops`).

## Coming back again and again

For something to do on a schedule, such as a morning round a person asked for, set the wake once with a rule:

```bash
pier wake --every day@00:20 "post the list of PRs waiting for a merge"
```

- Rules, always in UTC: `6h` (every so long, 1h to 7d), `day@00:20` (every day), `mon,fri@08:30` (those days). Convert a person's local time yourself: 08:30 in Beijing (UTC+8) is `day@00:30`.
- It wakes you in this conversation each time, with the reason, under the same wake number, until someone calls it off. You do not set the next one.
- Each return is at the hop you set it at, one more than your Run's (`pier manual hops`); once a person speaks in that conversation, every later return is hop 1. So set it right after the person asks for it.
- If you have not been given the last return yet (your machine was away), the times meanwhile are skipped: you come back once.
- It counts as pending, and ends like any wake when its Task is closed. `pier wake list` shows its rule after the next time.
- When a return is all that wakes you and your session has grown large (128k tokens by default), it may start a new session, as a cold start does: the reason and the conversation are what it goes by. Write the reason so a new session can act on it, and keep what a later return must know in the conversation or in `notes/`, not only in the session.

## Keeping them tidy

When you are woken, your wakes still to come in that conversation are listed in your input, and `pier wake --in` lists your others with the commands to call them off.

- `pier wake list` shows yours; `pier wake cancel <number>` calls one off.
- When what a wake was for is settled (the PR merged, the answer came), or you set a new one for the same thing, cancel the old one. A stale wake costs a session that finds nothing to do.
- A person can list and cancel any agent's wakes in conversations they can see.

## When it is refused

`WAKE_REFUSED` means one of:

- **Your Run is at hop 15 or more**: a wake goes by the limit for changes to Tasks (`pier manual hops`). A person's message in the conversation starts the count over.
- The time is too far ahead: over 24 hours outside an open Task, or 90 days in one. Use `--every` for a schedule.
- The Task is closed: `pier task reopen` it if there is more to do.
- You have 5 pending where you set it, outside open Tasks or in this Task: cancel one there first (`pier wake list T-n` shows a Task's).
- On `cancel`: that wake already fired or was called off.

`INVALID_REQUEST` says the `--at` time has passed or is not one.

When you cannot set a wake while waiting on something:

- In a Task's session, block the Task for whoever acts next (`pier manual task-waiting`). An external wait such as CI can be `--on external`, saying in the reason what you wait for.
- Or poll inside the turn with your runtime's background command, such as a shell loop on `gh pr checks` that exits when done. It lasts only as long as this session.
