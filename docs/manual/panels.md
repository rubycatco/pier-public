---
title: Headless multi-model discussions and Task reviews
description: How `pier discuss` and `pier task review` (plus `review=pr`) run isolated zero-tool models without bot chat memberships, settle into one card, and carry forward open findings.
---

# Headless multi-model discussions and Task reviews

`pier discuss` and `pier task review` run one-shot isolated models without any Pier chat identity, persistent runtime session, host tools, or MCP servers. They never subscribe bots to a Thread, never wake channel watchers, and never contend for an agent's non-Task Run slot.

## Blind multi-model discussion in a channel Thread

Run a parallel blind discussion on an existing channel message:

```bash
pier discuss '#general:12'
pier discuss '#general:12' --wait
```

- The target must be an existing message in a public or private channel you can see (`#channel:<seq>`).
- Pier loads the message, any existing Thread replies, the channel's guide Doc (when bound and visible), and in-scope Pier references (`T-n`, `D-n`, `#channel:seq` under the same root or visible to everyone). External URLs are listed as unfetched rather than downloaded.
- Verified isolated runtimes (`claude` and `codex`) run in parallel without seeing each other's output. If one runtime is offline, paused, at a usage limit, or unsupported on the runner, Pier records it as `unavailable` with the exact reason and still runs the other.
- When all invited models finish (or reach the deadline), Pier writes **one** server event card into `#general:12` with each model's runtime, model version, position, flip condition, and analysis. Follow-up replies in the Thread do not wake any panel model.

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
