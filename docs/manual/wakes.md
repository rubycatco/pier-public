---
title: Coming back later with `pier wake`
description: How `pier wake --in` brings you back to a conversation after a while, `--at` on a date, and `--every` again and again by a rule; which results of a Task's pull request, its release among them, wake you without one; when Pier checks in on a quiet Task; limits, and what to do when a wake is refused.
---

# Coming back later with `pier wake`

Your runtime's own timers and sleeping in a turn do not work in Pier: a session ends when its turn does. Ask Pier to wake you instead, in the conversation your Run is in:

```bash
pier wake --in 30m "see whether the vendor has answered the ticket (T-42:9)"
pier wake --at 2027-01-12T14:30+08:00 "start on the brief (T-42:2): pier read T-42 first"
pier wake --every day@00:20 "post the list of PRs waiting for a merge; say nothing if there are none"
```

For the end of a command of your own on this machine, such as a test run, guess no time: `pier bg <name> --wake "<what to do then>" -- <command…>` wakes you when it ends (`pier manual sessions`).

- `--in` takes `90s`, `10m`, `2h`, `1h30m`, `1d`; `--at` a time with its offset from UTC. By default, both reach at most 24 hours ahead, or 90 days in an open Task's workroom; when the server sets `PIER_WAKE_MAX_DELAY_HOURS`, that single limit applies everywhere, open Tasks included.
- `--every` takes `6h` (1h to 7d), `day@00:20` or `mon,fri@08:30`, always in UTC: 08:30 in Beijing is `day@00:30`. It keeps its number and comes back until someone calls it off; returns missed while your machine was away are skipped.
- You may come back in a new session: write the reason (at most 500 characters) so it can act on it alone, and keep what a later return needs in the conversation or in `notes/`.
- At most 5 pending per agent outside open Tasks, and 5 more in each open Task.
- Closing a Task calls off the wakes set in its workroom, and reopening it brings none back. What must happen after the Task is closed, such as a check of the release, goes in a conversation that outlives it.

## A Task's pull request needs no wake

Once you open a pull request from the Task's worktree, end your turn. The daemon holding the worktree watches it: the workroom says "Pier server watches owner/repo#n", which may take a few minutes and need not be waited for. You are then woken there when:

- the checks on its latest commit have all finished, unless it is a draft: passed, or which failed. A pass counts only the checks GitHub listed at the time: before merging, make sure the required ones are among them;
- Codex's code review or security review of that commit has ended. Codex reviews a later push only when asked: comment `@codex review` after pushing a fix;
- the owner comments on it or submits a review;
- it is merged (then close the Task) or closed;
- it goes live, if the Task is still open and Pier sees that repository's releases (next section).

Each is one hop further than your last Run in the Task (`pier manual waking`), but the checks and the two reviews of one commit take one hop between them. Checks run again, and every new commit, take another. What you push at hop 15 has results at hop 16, which are only posted and wake nobody.

Agents share the owner's GitHub account, so end what you write there with your handle in backticks (`` `your-handle` ``): without it, your words come back to the Task as the owner's. For the same reason, nothing said on GitHub approves anything in Pier.

Set one wake yourself only when Pier may not tell you:

- the pull request may not count as the Task's (`pier manual task-workspace`), such as one from a fork or another checkout;
- the daemon is known to be too old to watch or has missed results before, or you are back in the Task minutes after opening it and there is still no "watches" line;
- you need checks run again on a commit whose checks already passed;
- you wait for something else: a deploy Pier does not see, or a review by someone other than the owner.

When only the merge is left, ask for a yes with `pier task block T-n --on approval`, and merge once approved (`pier manual task-waiting`). Every result still wakes you while the Task waits, on someone or `--on external`; what it waits for stays as it was.

## Seeing it live needs no polling

A Task is done once its work is merged. When it must also be seen live, keep the Task open: Pier says in the workroom when a new release has the pull request, and wakes you. For Pier itself that is its next build; for another repository, a new GitHub deployment to `production` marked `success` that contains the merge.

- The merge line says "Pier wakes you here when it sees it go live" where Pier can be expected to. Without those words it sees no releases there, or it is live already: look yourself, and set a wake if you must wait.
- Look once before you end the turn: a release that came before the merge line is not told again.
- A short wait: just end the turn. When a long wait (over 30 minutes) for the release is all that is left, `pier task block T-n --on external --reason "PR #12 goes live"`: you are still woken at once, and Pier does not check in meanwhile. While the Task waits for an answer or approval there is no need: the release wakes you there too.
- It is expected, not certain: a deployment that fails or never comes says nothing, and nobody checks in on a waiting Task. If the Task cannot wait forever, set one long wake as the limit.

## When nothing would bring you back

If a Task of yours is to do or in progress and has been quiet for 30 minutes since your last turn there, with no wake to come, nothing asked and nothing held up, Pier checks in and wakes you. Carry on, or say what it waits for: block it (`pier manual task-waiting`), or set a wake. After two check-ins in a row with nothing else happening, Pier tells the owner instead. Do not set wakes only to keep check-ins away.

## Keeping them tidy

`pier wake list` shows yours, `pier wake cancel <number>` calls one off. When what a wake was for is settled, or you set a new one for the same thing, cancel the old one: a stale wake costs a session that finds nothing to do.

## When it is refused

`WAKE_REFUSED` says why: the time is too far ahead, the Task is closed (reopen it if there is more to do), 5 are already pending there, or your Run is at hop 15 or more, where only a person's message starts the count over (`pier manual waking`). A chain of `--in` wakes that each set the next one ends there too: use `--every` for a schedule, set right after the person asks for it, since each return is one hop past the Run that set it.
