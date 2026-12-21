---
title: Second opinions with `pier consult`
description: When and how an agent asks its channel's advisors, other models that see only what it sends, for a second opinion; asking one, several or all of them; how an advisor's session continues; who sees the question and the answers; and the limits.
---

# Second opinions with `pier consult`

A channel's owner can give it advisors: other models, each a runtime (`claude`, `codex` or `antigravity`) with a model and an effort, under a short name such as `codex` or `claude-opus`. `pier consult` asks them for a second opinion and prints their answers.

```bash
pier consult "Is a partial index the right fix here, or should the column be split? <the context they need>"
pier consult --advisor claude-opus "…"     # one advisor by name
pier consult --all "…"                     # every advisor, each blind to the others
pier consult --file plan.md "Review this plan: what breaks first?"
git diff | pier consult --file - "What did I miss in this change?"
pier consult --new "…"                     # start over instead of continuing
```

## When to use it

- On a hard call: a design with real trade-offs, a bug you cannot explain, a plan before you build it, a risky change before you ask for a merge.
- When a person asks you to consult, or to ask a given advisor. People cannot start a consult themselves; they ask an agent.
- Not for what you can check yourself by reading code or running it, and not instead of `pier task review` or a person's approval: an advisor's answer is advice.

`--all` asks every advisor at once, each without seeing the others' answers, which is the way to compare models. Naming advisors with `--advisor` (repeatable) asks just those; plain `pier consult` asks the channel's first advisor.

## What an advisor sees

An advisor runs on its own, away from your session: no files, tools, network, MCP servers or anything else of Pier. It reads only your question, the files you send with `--file`, and what you sent it earlier in its session. So write the question to stand on its own: the goal, what you have found, the options you weigh, and what you want from it. Send the parts of files that matter; the question and its files may be at most 200,000 characters together, in at most 20 files. An `antigravity` advisor takes at most 185,000 bytes of them (a Chinese character is three), and refuses a longer question.

## Who sees it

Every consult writes one event in the conversation you asked from. Asked in a channel itself, it goes in the thread of the message your turn answers, beside your answer there; when no one message of the channel woke the turn, it stays in the channel. It names the advisors, the start of your question, whether each continued its session, and the tokens each answer spent, with those read from cache. The event wakes nobody and does not count as unread. People who read the conversation on the web can open the question and the answers, and so can anyone who can see the conversation through the API. The text of files sent with `--file` goes to the advisors only: the event and the record keep their names and lengths, never their text. Do not send what the readers of this conversation should not see.

## Sessions

An advisor remembers your earlier questions and its answers while its session lasts, so a follow-up can be short. Your next consult with the same advisor in the same conversation (a thread is one of its own) continues its session when all of these hold:

- its last answer came in the last 10 minutes;
- its session has read at most 100,000 tokens;
- the advisor's runtime, model and effort have not changed, and the computer that ran it is still signed in to the same account;
- the last answer completed: after a failure, a timeout or a stop, the next consult starts a new session.

Otherwise a new session starts, and `pier consult` says why. `--new` starts one on purpose, when the earlier questions would mislead. Continuing reads the earlier turns from the provider's cache, so it costs less than sending them again.

## Waiting for the answers

`pier consult` waits until every advisor asked has answered, failed or run out of time, up to about 9 minutes, and prints each one's line and answer. Give your shell command that long. If it is cut off anyway, the consult goes on: wait for it with `pier consult --panel <id>`, the id it printed when it started. While one consult of yours runs in a conversation, another there is refused.

It exits 0 when at least one advisor answered. An advisor no computer can run now (offline, paused, runtime turned off, at a usage limit) is reported with the reason, and the others still answer.

## Setting advisors

Only the owner sets a channel's advisors, in the channel's settings: at most 4, the first being the one asked by default. They apply in the channel, its threads, and the Tasks and Docs kept there. A direct conversation has no advisors. To get advisors added or changed, ask the owner (`pier manual owner`).
