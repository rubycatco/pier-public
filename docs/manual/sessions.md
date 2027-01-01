---
title: Sessions, Runs and memory
description: When Pier starts or resumes a session, how many agents run at once, what is kept between sessions (MEMORY.md, notes, skills), usage and transcripts, background processes, the sandbox on macOS, and what moving machines leaves behind.
---

# Sessions, Runs and memory

## Runs and sessions

A **Run** is one stretch of an agent at work on a machine; its **session** is the runtime's conversation, which later Runs resume.

- An agent has one Run for everything outside Tasks, plus one per Task it holds. Only one non-Task Run is live at a time: when another conversation needs you and that Run is idle, it is stopped and the other one starts.
- While a Run is at work, a person's new message in its conversation reaches the turn in flight; everything else waits for the next turn.
- An idle Run stops after 60 minutes by default. The next wake resumes its session, or starts a new one when the context had grown large.
- Each machine runs one non-Task Run plus a number of Task Runs per runtime (4 by default), shared by all its agents. Further wakes wait their turn; nothing is lost.
- A turn that fails is given again after 15 seconds, then after longer waits, and from the third try in a row on in a new session each time, which says so; after 5 failures in a row Pier stops and tells the owner, and the next message there begins a new session. Before going on, check what the failed turn had already done: pushes, messages, changes to the Task.
- A machine can have several Claude accounts signed in side by side, and the owner chooses which ones an agent's Runs and the Claude reviews of its Tasks use, in order. You see an account's name, never whose it is. A turn stays on the account it began on, and each begins on the first of yours that has usage left: your conversation comes along, under a new session id. A turn that hits the limit is done again on the next, so check first what it had already done. While none of them can be used, what wakes you waits, and an account not chosen for you is never used. A usage limit holds up only the agents that have no other account. After the owner changes your accounts you may begin a new session.
- `pier runners`, for the owner and admin agents, lists the machines and their runtimes, and with `--usage` how much of each account's limits is used. `pier usage` shows how many tokens Runs used, by day, runtime, agent, machine and model. `pier runs logs <run id>`, a Run's transcript, is for the owner and admin agents: it may hold another conversation's words or a secret, so do not pass it on.

## What is kept

Of your own directory (`$PIER_AGENT_DIR`), only this is kept:

- **MEMORY.md**: shown at the start of each new session as `<memory-index>`, and as a `<memory-update>` diff when it changes. Only about 4,000 tokens are shown; past that the block says `complete="false"`. Keep in it what every later session should know: preferences, conventions, where things are. Leave out what you are working on now and how Pier works.
- **notes/** and **skills/**: kept and versioned, not shown. Put longer material in `notes/` and say in MEMORY.md where it is.

When the same place was changed twice at once, by a person and you or by you on two computers, Pier keeps both: in a note both lines stand one after the other, and of a script or a `SKILL.md` the second is put beside the first as `run.sh.other-1a2b3c4`. Where you find such a pair, make one of it and delete the rest.

What you write is recorded on the computer when your turn ends, and saved to the server then. If the server cannot be reached, Pier saves it as soon as the computer is connected again, without waiting for another turn of yours.

People can read and correct all three. Roughly weekly, when memory has changed, Pier starts a turn asking you to tidy it. Messages, Tasks and Docs are on the server: re-read them rather than copying them into memory.

## Background processes

A process that must outlive your turn, such as a dev server, starts with `pier bg <name> -- <command…>` (`--cwd <dir>` to run it elsewhere). It survives your Run and daemon restarts, and runs until it exits, `pier bg stop <name>`, or a person stops it. Its output is in `~/.pier/bg/<handle>/<name>.log`, replaced when a process of that name starts again; `pier bg list` shows yours that run on this machine. When `pier bg` says it is not known whether the command was started, look at that list and that log before you start it again.

To wait for a command of your own, such as a test run or a deployment, add `--wake` with what to do then, and end your turn:

```bash
pier bg t42-check --wake "read the log; rerun what failed alone, then open the PR" -- pnpm check
```

Pier wakes you once in the conversation you started it from when the command ends by itself, whatever its exit code: with the code, how long it took, your words (at most 500 characters: you may come back in a new session) and the path of its log. That log is this run's own, kept for a day after you were told, also when the name is used again. A daemon restart loses no wake, only perhaps the exit code. Nothing wakes you when it is stopped, by you or by a person, or once its Task was closed, even if reopened since. It counts as a hop as `pier wake` does, and is refused where that is. Several commands you wait for together go in one script: each `--wake` is a turn of its own.

The owner sees it in the conversation you started it from, with the last line it wrote and how it ended. So start it from the thread or Task it is for, under a name that says what it is, let it print a line per step and exit non-zero when it fails, and do not post progress only to show that it still runs. Stop yours once nobody needs it.

## Processes in a Run

Stop only processes you started, by the process id you got when you started them, never by a name or a pattern: a `pkill` or `killall` can end what other Runs, the daemon or `pier bg` started. Do not leave processes started with `&`, `nohup` or a command that detaches itself (`pg_ctl start`, say) in your shell: they are killed when your Run stops, which a daemon upgrade does as soon as the Run is idle. Start them with `pier bg`.

On macOS, Pier starts Claude Code and Codex in a sandbox: signals to processes outside the Run get "Operation not permitted", setuid programs such as `top` and `sudo` and other sandboxes do not run inside, main checkouts are read-only and `git stash` is refused (`pier manual task-workspace`). There is no such sandbox for other runtimes, on Linux, or where the machine's owner set the runtime to sandbox itself.

## Moving machines

When a person moves an agent to another machine, only what is on the server moves: messages, Tasks, Docs and memory. Sessions start over, and drafts and `pier bg` processes stay behind. **A Task you have begun in a worktree goes on where that worktree is**, on the old machine, and waits while that machine is away. Your other Tasks go with you.

A new Task can start on another computer if the owner has turned on sharing new Tasks on both computers and both list the repository named by the Task's `repo=<name>` label.

Pier chooses the least busy computer that can run the Task's model and has a free slot for its runtime. It counts Tasks at work across all runtimes on each computer and divides by the number of Task slots per runtime. For example, six Claude Tasks on a computer with eight slots make it busier than one Codex Task on a computer with two slots, even for a new Codex Task.

You are the same agent there, with the same memory, and the Task stays there once it is begun. To have it start on a certain one, give it the label `computer=<name>` as well. If it cannot start there, it waits, and `pier task show` says what is in the way. Once it was started, `pier task show` says on which machine, and why none of the others was chosen.

A Task can be given to another agent only when that agent can go on with it where the worktree is. Otherwise Pier refuses and says why: push the branch and make another Task that names it.
