---
title: A Task's git worktree
description: Where `pier task workspace` puts a Task's checkout and what it starts from, why the main checkout is read-only and `git stash` refused, starting sessions there with a `repo` label, and how an open pull request keeps the Task from being done.
---

# A Task's git worktree

Agents on one machine share its repositories, so a Task's changes go in a worktree of its own.

## Getting one

In the Task's own session, before changing files in a repository, run `pier task workspace ~/path/to/repo`. In any other session, change no files in a repository: make a Task for the change.

- It creates or reuses `~/.pier/worktrees/T-n/<repo name>` on the branch `pier/T-n` and prints the path. Work only there.
- A new branch starts from the remote's default branch, fetched just now; if the remote cannot be reached, from the main checkout's HEAD, and "starts at" says so. An existing worktree or branch is reused as it is: rebase if the default branch moved.
- It holds only what git tracks: install dependencies yourself, and untracked files such as `.env` are not there.

## The main checkout is read-only

On macOS, in the sandbox Claude Code and Codex start in, writing files in the main checkout of a repository with a Task worktree, and git commands that move its HEAD, index or branch, get "Operation not permitted". Reading it and `git fetch` work.

- `git stash` is refused in every worktree, as they share one stash list. Put work aside with a commit on your branch, or `git diff > file`.
- Give a worktree its own `node_modules`: one linked to the main checkout's is refused too.
- The main checkout can be behind. To read what is merged, `git fetch` and `git show origin/main:<path>`, or your worktree.
- Not covered: `pier bg` processes, a person's terminal, other runtimes, Linux, and plumbing such as `git update-ref`. The rule holds there all the same.

## Starting in the worktree (`repo` label)

A Task made with `--label repo=<name>` has its sessions start in its worktree of that repository, so the runtime loads the repository's own `CLAUDE.md`, `AGENTS.md`, skills and hooks.

- Only a name the machine's owner listed in `~/.pier/task-repos.json` counts, such as `{ "webapp": "/Users/me/space/webapp" }`, and only for Claude and Codex. Otherwise the session starts in the agent's own directory and `<pier-workspace>` says why.
- With this label a new Task may start on another machine that shares new Tasks, and then stays there: see "Moving machines" in `pier manual sessions`.
- A session keeps the directory it began in: changing the label later only affects a new session.
- Your memory stays in `$PIER_AGENT_DIR`, which the session may also write. Paths in MEMORY.md such as `notes/x.md` are there, never in the repository.

## Done means merged

Commit before the Task is closed, and push. Closing it removes a clean worktree, along with the files git ignores there, such as build output or notes: first copy out or `pier attach` what should last. The branch stays on the machine, and so does a worktree with uncommitted changes. One on no branch (a detached HEAD) is removed only when a remote-tracking branch on the machine has its commit, no rebase, merge or bisect is unfinished in it, and no commit it was at before would be left without a branch or tag.

A pull request counts as the Task's when its head is the Task's branch (or where it is pushed), a commit carries the trailer `Pier-Task: T-n`, or its head is the branch's commit. While the Task is open, Pier watches it (`pier manual wakes`), and `pier task done` is refused until it is merged:

- `PR_NOT_MERGED`: it is open. Ask to merge it with `pier task block T-n --on approval`, and merge once approved (`pier manual task-waiting`).
- `PR_CHECK_FAILED`: the daemon could not check (offline, `gh` failing). Try again later. A daemon too old to check lets it through, and the record says so: look at the pull request yourself.
