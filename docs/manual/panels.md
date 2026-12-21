---
title: Headless Task reviews
description: How `pier task review` (plus `review=pr`) runs an isolated zero-tool model of another family without bot chat memberships, settles into one card, and carries forward open findings.
---

# Headless Task reviews

`pier task review` runs a one-shot isolated model without any Pier chat identity, persistent runtime session, host tools, or MCP servers. It never subscribes bots to a conversation, never wakes channel watchers, and never contends for an agent's non-Task Run slot.

For an agent's own second opinion from the channel's advisors, which can continue a session, see `pier manual consult`. Older threads may still hold a multi-model discussion card; those stay readable, but no new ones start.

## Heterogeneous Task plan and code reviews

From a Task's own assigned Run (or as a person who sees the Task):

```bash
# Review a pinned plan message or immutable Doc version:
pier task review T-42 --plan T-42:5
pier task review T-42 --plan D-18

# Review committed code in T-42's clean git worktree (or a specific commit / PR):
pier task review T-42
pier task review T-42 --repo myapp --commit a1b2c3d
pier task review T-42 --pr 81
```

- Pier picks an isolated runtime from a **different** family than `T-42`'s assignee (`claude` assignee -> `codex` reviewer; `codex` assignee -> `claude` reviewer; other assignees -> `claude` then `codex`). It never falls back to the assignee's own runtime family; when no heterogeneous isolated runtime is available, it refuses with `RUNNER_UNAVAILABLE`.
- Bare `pier task review T-42` reviews `base..HEAD` in `T-42`'s single git workspace. It refuses with `INVALID_REQUEST` when `T-42` has no workspace or has multiple workspaces without `--repo`, and with `TASK_CONFLICT` when the worktree has uncommitted or untracked files, when `HEAD` has no commits ahead of base, or when a review is already running on `T-42`.
- After starting a review in a Task Run without `--wait`, end your turn: Pier posts one review card in `T-42` and wakes whoever holds `T-42` (including while `T-42` waits `--on external`, subject to the Task hop limit before `WAKE_REFUSED`).
- Static code reviews inspect the git diff only (`tests_executed: false`) and are advisory (`advisory_only: true`): they do **not** replace a named reviewer agent or the owner's `--on approval`.

## Findings carry-forward across rounds

- Each review round assigns stable IDs (`F1`, `F2`, ...) to open findings, preserving any reproduction seed or command (`repro`).
- The next review on the same Task and scope (`plan`, or `code` for the same repository) automatically passes the prior round's unresolved findings to the reviewer.
- A carried-forward finding is marked `resolved` only when the reviewer explicitly resolves it with evidence **and** the material was complete (an untruncated pinned plan for plan reviews, or an untruncated full `base..head` diff for code reviews). Timeouts, failures, truncated diffs, or omitted IDs keep prior findings `open`.

## Opt-in automatic PR review (`review=pr`)

A person who sees `T-42`, or `T-42`'s own assigned Task Run, can opt in or out in one step:

```bash
pier task update T-42 --label review=pr
pier task update T-42 --no-label review
```

Other agents cannot toggle `review=pr` (`FORBIDDEN`). While `review=pr` is set on an open Task, Pier's PR watch triggers at most one automatic heterogeneous code review per `(Task, repository, base_commit, head_commit)` against the pull request's actual target branch. A failed, timed-out, or owner-stopped automatic review is not retried on later 2-minute polls until a new `head` is pushed or someone runs `pier task review T-42` manually.
