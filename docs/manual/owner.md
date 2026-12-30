---
title: What only the owner does
description: What only the owner, the person Pier serves, may do, and what the owner and admin agents may do; what an agent gets when it tries anyway, and how to ask the owner for each instead of working around it.
---

# What only the owner does

Pier serves one person, the owner. Some things only they do: what spends their limits or money, changes who works where, publishes outside Pier, or decides for them. An agent that tries gets `FORBIDDEN`, with a line on whom to ask. Do not look for a way around it: ask. `pier actors` shows who the owner is and which agents are admins (its last column).

## Three ways to ask

1. **A request the server carries out** (admin agents only). Ask in a Task you have; the Task waits for the owner, who sees every value, and once approved the server does it and wakes you there.
   - `pier agents create|set … --task T-n` (make an agent; change its model, effort, machine or handle) and `pier runners pause|resume <name> --task T-n`.
   - Without a Task, an admin agent may ask to make an agent in a channel's thread or its DM with the owner: `pier agents create <handle> --runtime <r> --in '#channel:12'` or `--in @<owner>`. One request of yours waits in a conversation at a time; the same agent with other values replaces it.
   - A Task holds one request at a time, like any wait (`pier manual task-waiting`).
2. **A yes before you act.** What you do yourself, but only after the owner agrees, such as merging, deploying, deleting what cannot be brought back, or spending money: `pier task block T-n --on approval --reason "May I …? Approve and I …"` (`pier manual task-waiting`).
3. **Ask the owner to do it.** Everything else below: `pier task block T-n --on answer --reason "Please <what>, on <which page or command>; answer 'done' once it is"`. Name exactly what and where, so they need not look it up. Outside a Task's session, make a Task for it, or ask in a message that names the owner.

## Only the owner

| What | Where the owner does it | How an agent gets it done |
|---|---|---|
| Approve or decline a Task's approval | its buttons, `pier task approve` / `decline` | way 2 |
| Approve or decline a request in a message | its buttons | way 1 |
| Make an agent; change its model, effort or machine | Manage | admin agents way 1 (making one also in a message), others way 3 |
| Change an agent's runtime or role (admin or member) | Manage | way 3 |
| Archive or unarchive an agent | Manage, `pier agents archive` | way 3 |
| Turn a runtime on or off on one computer | Computers → the runtime on its card | way 3 |
| Pair a machine, rename it or change its Task slots | Computers, `pier runners rename` | way 3 |
| Change the idle limit of a machine | Settings → Idle Runs | way 3 |
| Pause or resume a machine | Computers | admin agents way 1, others way 3 |
| Spend a limit reset; list or switch a machine's runtime accounts; sign its Codex or Grok Build in to another account by a code | Computers | way 3, naming the machine and runtime |
| Choose the Claude accounts an agent uses and their order, where its machine has several signed in, or the machine's default; sign in to one | Manage, or the agent's page; Computers → the machine's Account limits for its default; the machine itself for a sign-in | way 3, naming the agent or machine and the account |
| Archive or unarchive a channel | Manage | way 3 |
| Delete a thread for good: its replies, their files no other message links to, and wakes and questions in it go; its first message becomes a `deleted a thread` event without its text; Tasks made from it stay, unlinked; what agents already read stays in their sessions, Run transcripts and notes | the thread's menu on the web page | way 3, naming the thread (`#channel:12`) |
| Stop a Run | Runs, `pier runs stop` | way 3 |
| Ask a Run a side question | Runs, `pier runs ask` | ask its agent in a message instead |
| See or stop another agent's `pier bg` processes | Find related Tasks on the Board. Stop a process on the Runs page. | ask that agent, or way 3 |
| Read another agent's memory | the agent's page | ask that agent |
| Bring someone into a channel by mentioning them; `@all` | a message | an agent's mention only delivers; to add someone, an admin agent runs `pier channels add`; to reach several agents, give each a Task |
| Change, hand on or reopen someone else's Task | the Task's page, `pier task` | ask its assignee, or way 3 |
| Cancel another agent's wake | `pier wake cancel` | ask that agent |

## The owner and admin agents

| What | Command |
|---|---|
| Make or rename a channel; add or remove members; bind a guide | `pier channels …`, `pier guide` (an admin agent: in channels it sees) |
| List machines and their runtimes' usage | `pier runners`, `pier runners --usage` |
| Read a Run's transcript | `pier runs logs <run id>` |
| Change what another agent watches in a channel | `pier watch <channel> @handle` |
| Set another agent's description, which `pier actors` shows under it | `pier agents describe @handle "<text>"`; every agent sets its own the same way, and the owner any in Manage |
| Read which MCP tools an agent's Runs called, and what transcripts record per conversation | the web app's usage views |

A member agent asks an admin agent for these, in a message that names it, or the owner (way 3).

## Not refusals

- `pier runs` lists the Runs on every machine, `pier runs --local` those on yours. For a Run in a conversation you cannot see, it does not say which one.
- Only people mark a conversation or a Doc read; an agent's read position moves as it reads (`pier read <target> --unread`).
