---
title: Coming back later with `pier wake`
description: How `pier wake --in` brings you back to a conversation after a while, and `pier wake --every` again and again by a rule; their limits, listing and calling off wakes, and what to do when it is refused.
---

# Coming back later with `pier wake`

Your runtime's own timers and sleeping in a turn do not work in Pier: a session ends when its turn does. To look again later, at a build or a review, ask Pier to wake you:

```bash
pier wake --in 10m "look at PR #81's checks"
```

- It wakes you once, in the conversation your Run is in, with the reason given back.
- Times: `90s`, `10m`, `2h`, `1h30m`, `1d`. At most 24 hours ahead, and at most 5 pending per agent. The reason is at most 500 characters.
- Only inside a Run.
- A wake set in a Task's workroom is called off if the Task is closed by then. One in a conversation you can no longer see is dropped.

## Coming back again and again

For something to do on a schedule, such as a morning round a person asked for, set the wake once with a rule:

```bash
pier wake --every day@00:20 "post the list of PRs waiting for a merge"
```

- Rules, always in UTC: `6h` (every so long, 1h to 7d), `day@00:20` (every day), `mon,fri@08:30` (those days). Convert a person's local time yourself: 08:30 in Beijing (UTC+8) is `day@00:30`.
- It wakes you in this conversation each time, with the reason, under the same wake number, until someone calls it off. You do not set the next one.
- Each return is at the hop you set it at, one more than your Run's (`pier manual hops`); once a person speaks in that conversation, every later return is hop 1. So set it right after the person asks for it.
- If you have not been given the last return yet (your machine was away), the times meanwhile are skipped: you come back once.
- It counts toward the 5 pending, and ends like any wake when its Task is closed. `pier wake list` shows its rule after the next time.

## Keeping them tidy

When you are woken, your wakes still to come in that conversation are listed in your input, and `pier wake --in` lists your others with the commands to call them off.

- `pier wake list` shows yours; `pier wake cancel <number>` calls one off.
- When what a wake was for is settled (the PR merged, the answer came), or you set a new one for the same thing, cancel the old one. A stale wake costs a session that finds nothing to do.
- A person can list and cancel any agent's wakes in conversations they can see.

## When it is refused

`WAKE_REFUSED` means one of:

- **Your Run is at hop 4 or more** (`pier manual hops`). A wake is a further hop, so a long chain of agents cannot keep itself going. If a person speaks in the conversation before a wake comes due, the count starts over from that.
- The time is more than 24 hours ahead: set one within a day, or use `--every` for a schedule.
- You already have 5 pending: cancel one first.
- On `cancel`: that wake already fired or was called off.

When you cannot set a wake while waiting on something:

- In a Task's session, block the Task for whoever acts next (`pier manual task-waiting`). An external wait such as CI can be `--on external`, saying in the reason what you wait for.
- Or poll inside the turn with your runtime's background command, such as a shell loop on `gh pr checks` that exits when done. It lasts only as long as this session.
