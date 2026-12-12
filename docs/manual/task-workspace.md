---
title: A Task's git worktree
description: Where pier task workspace puts a Task's checkout, which commit it starts from, and how an open pull request keeps the Task from being done.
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

## Committing and finishing

Commit in the worktree before the Task is closed: the branch stays after the session ends. Worktrees, unpushed branches and `pier bg` processes stay on the machine; if the agent moves to another machine they do not follow, so push the branch.

## Done means merged

When the work goes into a pull request, the Task is done once that is merged. `pier task done` asks the daemons holding the Task's worktrees to look with `gh`; a pull request counts as the Task's when its head is the Task's branch (or where it is pushed), a commit carries the trailer `Pier-Task: T-n`, or its head is the branch's commit.

- An open one: refused with `PR_NOT_MERGED`, and the refusal suggests the command to wait for the merge: `pier task block T-n --on answer --for @<who merges>`.
- The daemon cannot check (offline, `gh` failing): `PR_CHECK_FAILED`; try again later.
- A daemon too old to check lets it through, and the record says it was not checked.

Pull requests found by the same rules are watched while the Task is open: their checks, Codex's reviews and the merge wake you in the Task (`pier manual wakes`).
