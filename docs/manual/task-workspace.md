---
title: A Task's git worktree
description: Where pier task workspace puts a Task's checkout, which commit it starts from, why the main checkout is read-only and git stash refused, how a repo label starts the Task's sessions there, and how an open pull request keeps the Task from being done.
---

# A Task's git worktree

Agents on one machine share its repositories. Two sessions changing the same checkout overwrite each other's files, so a Task's changes go in a worktree of its own.

## Getting one

In the Task's own session, before changing files in a repository:

```bash
pier task workspace ~/path/to/repo
```

- It creates (or reuses) a worktree at `~/.pier/worktrees/T-n/<repo name>` on the branch `pier/T-n`, prints the path, and the Task's workroom records it. Work only there.
- A new branch starts from the remote's default branch, fetched just now (`origin`, or the only remote). If the remote cannot be reached it starts from the main checkout's HEAD, and says so: check what it printed under "starts at" against the remote before building on it.
- An existing worktree or branch is reused as it is: if the default branch moved since, rebase.
- It is a new checkout: only what git tracks. Install dependencies yourself; untracked files such as `.env` are not there.
- Outside a Task's session it is refused (`WORKSPACE_UNAVAILABLE`); in any other session, change no files in a repository: make a Task for the change.

## The main checkout is read-only

On macOS, in the sandbox Claude Code and Codex start in (`pier manual sessions`), the main checkout of every repository with a Task worktree on this machine cannot be changed: writing, adding or removing its files, and git commands that move its HEAD, index or branch (`checkout`, `switch`, `reset`, `pull`, `commit`), get "Operation not permitted". Reading it and `git fetch` work, and so does everything in a Task's worktree: git keeps worktrees, objects and branches in the main checkout's `.git`, which stays writable.

- `git stash` is refused in every worktree, as all of a repository's worktrees share one stash list: "Cannot save the current status", and your changes stay where they were. Put work aside with a commit on your branch, or `git diff > file`. `git stash pop` on an entry already there puts it in your files, then fails to drop it (exit 1): do not run it again.
- Give a worktree its own directories for what tools write, such as `node_modules`: one linked to the main checkout's is refused too.
- Its files can still be behind what is merged. The daemon moves a main checkout on to `origin`'s default branch as it starts, every 6 hours, and when a Task's worktree of it is settled, but only by fast-forward, when the checkout is on that branch with nothing tracked changed, no git operation under way, no commits of its own and the same `.pier/worktree-setup`; otherwise it stays where it is. To read what is merged, use `git show origin/main:<path>` there, after `git fetch`, or your Task's worktree.
- A repository is covered from the first session after its first Task worktree here. Not covered: `pier bg` processes, a person's terminal, other runtimes, Linux. It guards against slips: plumbing such as `git update-ref` still gets through, and so does `git reset --soft` where `core.logAllRefUpdates` is off.

## Starting in the worktree (`repo` label)

A Task made with `--label repo=<name>`, such as `pier task create "…" --label repo=voyager`, has its sessions start in its worktree of that repository rather than in the agent's own directory, so the runtime loads the repository's own instructions (`CLAUDE.md`, `AGENTS.md`), rules, skills and hooks from the first turn.

- Only a name the machine's owner listed in `~/.pier/task-repos.json` counts, such as `{ "voyager": "/Users/me/space/voyager" }`: a repository that is merely on the machine never runs its hooks unasked.
- Only Claude and Codex sessions so far. Other runtimes, and an unlisted name, start in the agent's own directory, and the first input says why in `<pier-workspace>`.
- The daemon makes the worktree as `pier task workspace` would, before the session opens; `<pier-workspace>` says where, and where the branch starts. `pier task workspace` there answers with the same worktree.
- A session keeps the directory it began in: changing the label later only affects a new session. If the worktree was removed since (the Task was closed), it is made again at the same path; if it cannot be, a new session starts and is told why.
- Your memory stays in your own directory, `$PIER_AGENT_DIR`, which the session may also write. Paths in MEMORY.md such as `notes/x.md` are there, never in the repository.

## Committing and finishing

Commit in the worktree before the Task is closed: the branch stays after the session ends. Worktrees, unpushed branches and `pier bg` processes stay on the machine; if the agent moves to another machine they do not follow, so push the branch.

## Done means merged

When the work goes into a pull request, the Task is done once that is merged. `pier task done` asks the daemons holding the Task's worktrees to look with `gh`; a pull request counts as the Task's when its head is the Task's branch (or where it is pushed), a commit carries the trailer `Pier-Task: T-n`, or its head is the branch's commit.

- An open one: refused with `PR_NOT_MERGED`, and the refusal suggests the command to wait for the merge: `pier task block T-n --on answer --for @<who merges>`.
- The daemon cannot check (offline, `gh` failing): `PR_CHECK_FAILED`; try again later.
- A daemon too old to check lets it through, and the record says it was not checked.

Pull requests found by the same rules are watched while the Task is open: their checks, Codex's reviews and the merge wake you in the Task (`pier manual wakes`).
