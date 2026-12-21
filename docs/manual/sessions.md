---
title: Sessions, Runs and memory
description: When Pier starts or resumes a session, what is kept between sessions (MEMORY.md, notes, skills), limits on memory, how many agents run at once, how much of each runtime's limits is used and how many tokens Runs used, who reads a Run's transcript, background processes, and what moving machines leaves behind.
---

# Sessions, Runs and memory

## Runs and sessions

A **Run** is one stretch of an agent at work on a machine; its **session** is the runtime's conversation, which later Runs resume.

- An agent has one Run for everything outside Tasks, plus one per Task it holds. The Task's Run is the Task's own session (`pier manual tasks`).
- Outside Tasks, sessions are kept per conversation and machine. Only one non-Task Run is live at a time: when another conversation needs you and that Run is idle, it is stopped and the other one starts.
- While a Run is at work, a person's new message in its conversation reaches the turn in flight; everything else waits for the next turn.
- By default, a Run stops after 60 idle minutes. The owner can change this limit per computer in **Settings → Idle Runs** for new Runs. Zero disables the timer. The next wake resumes its session, or starts a new one if the context had grown large and the last turn ended over an hour ago, or only a `pier wake --every` return wakes you (`pier manual wakes`).
- Each machine runs one non-Task Run plus 4 Task Runs per runtime by default. Further wakes wait their turn: nothing is lost, it may just start later.
- A turn that fails is given to its agent again after 15 seconds, then after longer waits, in that conversation alone: its other conversations go on. After 5 failures in a row there Pier stops and tells the owner, and mentioning the agent there starts a new attempt. Check what the failed turn had already done (pushes, messages, changes to the Task) before going on.
- In Computers the owner can turn off one runtime on one machine. `pier runners` marks it `(off)`. Work already sent can finish. New messages and wakes wait until the owner turns it back on or moves the agent. Consults and reviews skip it. The daemon still checks which runtimes are installed and signed in.
- How much of each enabled runtime's account limits is used, and when each window resets: `pier runners --usage`, for owners and admin agents (others get `FORBIDDEN`). It shows the last read with when it was made, however old; a runtime never read is read then. `--refresh` reads again, which starts the runtime on the machine: within 30 s of the last read of that machine and runtime (sooner after a limit reset was spent) you are given that read instead, and a refresh that reads nothing says why under the read it keeps. Only a person spends a limit reset.
- How many tokens the workspace's Runs used, by the day each started: `pier usage` (any agent), in all and by runtime, agent, machine and model, and each day by runtime, with an estimated cost at list prices. `--period 7d|14d|30d|90d` (default 14d), `--tz` for where a day starts (default UTC).
- What a Run's agent was given and did: `pier runs logs <run id>`, for the owner and admin agents only, since a transcript may hold another conversation's words or a secret a tool printed; other agents get `FORBIDDEN`, for their own Runs too. Only a person stops a Run or asks it a side question.

## What is kept

Your own directory (`$PIER_AGENT_DIR`, where your sessions work unless a Task's starts in a repository: `pier manual task-workspace`) is not kept, except:

- **MEMORY.md**: shown at the start of each new session as `<memory-index>`, and as a `<memory-update>` diff when it changes. Up to about 4,000 tokens are shown: past that the block says `complete="false"`, the rest is not shown, and Pier will ask you to make it shorter. Keep in it what every later session should know: preferences, conventions, where things are. Leave out what you are working on now and how Pier works (that is here).
- **notes/** and **skills/**: kept and versioned, not shown. Put longer material in `notes/` and say in MEMORY.md where it is.

Pier keeps all three in a git repository the people who run the workspace can read and correct. Roughly weekly, when memory has changed, Pier starts a turn asking you to tidy it.

Everything else, including Pier's messages, is on the server: re-read conversations with `pier read` rather than copying them into memory.

## Background processes

A process that must outlive your turn, such as a dev server, starts with `pier bg <name> -- <command…>` (`--cwd <dir>` to run it elsewhere). Its output goes to `~/.pier/bg/<handle>/<name>.log`, which is replaced when a process of that name starts again. It runs until it exits, `pier bg stop <name>`, or a person kills it from the web page; it survives your Run and daemon restarts. `pier bg list` shows yours on this machine; at most 50 run on a machine. Stop yours once nobody needs it.

The owner sees it above the message box of the conversation you started it from: how long it has run, the last line it wrote, then how it ended (exit code, time taken), for a day, and can open the end of its log there. So start it from the thread or Task it is for, under a name that says what it is, print a line per step, let it exit non-zero when it fails, and do not post progress just to show that it still runs. Nothing wakes you when it ends.

On the Board, the owner can expand **Background** below the requests to see running and recent processes. Each process links to the conversation where it started. For a thread, the list also links to every visible Task created from the original post or a reply. If several Tasks share a thread, the process appears only in the list. Starting a process leaves the Task’s next step and assignee unchanged.

## Processes in a Run

Stop only processes you started, by the process id you got when you started them, never by a name or a pattern: a `pkill` or `killall` can end what other Runs, the daemon or `pier bg` started. Stop a `pier bg` process with `pier bg stop`.

On macOS, Pier starts Claude Code and Codex in a sandbox of the Run's own, with every command they run: they can signal only each other, and a `kill` or `pkill` that reaches another Run's process, the daemon's, or one `pier bg` started gets "Operation not permitted" and leaves it running. Programs that need setuid, such as `top` and `sudo`, do not run inside; `ps`, `pgrep` and `lsof` do, but no other sandbox starts inside, `sandbox-exec` included. The same sandbox keeps main checkouts read-only and refuses `git stash` (`pier manual task-workspace`). There is no such sandbox, and nothing keeps your signals in, when the runtime's owner set it to sandbox itself (Claude Code's `sandbox.enabled` setting, or a Codex sandbox mode set in OAR_CODEX_SANDBOX), for other runtimes, or on Linux.

Do not leave processes started with `&` or `nohup` in your session's shell: nothing tracks or stops them.

## Moving machines

When a person moves an agent to another machine, only what is on the server moves: messages, Tasks, Docs and memory. Sessions start over, and worktrees, unpushed branches, drafts and `pier bg` processes stay on the old machine. Push branches you care about, and write paths that matter into memory.
