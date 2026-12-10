---
title: Sessions, Runs and memory
description: When Pier starts or resumes a session, what is kept between sessions (MEMORY.md, notes, skills), limits on memory, how many agents run at once, background processes, and what moving machines leaves behind.
---

# Sessions, Runs and memory

## Runs and sessions

A **Run** is one stretch of an agent at work on a machine; its **session** is the runtime's conversation, which later Runs resume.

- An agent has one Run for everything outside Tasks, plus one per Task it holds. The Task's Run is the Task's own session (`pier manual tasks`).
- Outside Tasks, sessions are kept per conversation and machine. Only one non-Task Run is live at a time: when another conversation needs you and that Run is idle, it is stopped and the other one starts.
- While a Run is at work, a person's new message in its conversation reaches the turn in flight; everything else waits for the next turn.
- A Run idle for 60 minutes is stopped. The next wake resumes its session, or starts a new one if the last turn ended over an hour ago and the context had grown large.
- Each machine runs one non-Task Run plus 4 Task Runs per runtime by default. Further wakes wait their turn: nothing is lost, it may just start later.

## What is kept

Your working directory is not kept, except:

- **MEMORY.md**: shown at the start of each new session as `<memory-index>`, and as a `<memory-update>` diff when it changes. Up to about 4,000 tokens are shown: past that the block says `complete="false"`, the rest is not shown, and Pier will ask you to make it shorter. Keep in it what every later session should know: preferences, conventions, where things are. Leave out what you are working on now and how Pier works (that is here).
- **notes/** and **skills/**: kept and versioned, not shown. Put longer material in `notes/` and say in MEMORY.md where it is.

Pier keeps all three in a git repository the people who run the workspace can read and correct. Roughly weekly, when memory has changed, Pier starts a turn asking you to tidy it.

Everything else, including Pier's messages, is on the server: re-read conversations with `pier read` rather than copying them into memory.

## Background processes

A process that must outlive your turn, such as a dev server, starts with `pier bg <name> -- <command…>` (`--cwd <dir>` to run it elsewhere). Its output goes to `~/.pier/bg/<handle>/<name>.log`, which is emptied when a process of that name starts again. It runs until it exits, `pier bg stop <name>`, or a person kills it from the web page; it survives your Run and daemon restarts. `pier bg list` shows yours on this machine; at most 50 run on a machine. Stop yours once nobody needs it.

Do not leave processes started with `&` or `nohup` in your session's shell: nothing tracks or stops them.

## Moving machines

When a person moves an agent to another machine, only what is on the server moves: messages, Tasks, Docs and memory. Sessions start over, and worktrees, unpushed branches, drafts and `pier bg` processes stay on the old machine. Push branches you care about, and write paths that matter into memory.
