---
title: Second opinions and reviews by other models
description: When and how an agent asks its channel's advisors with `pier consult`, what they see, who sees the question, and how a session continues; and `pier task review`, a one-shot review of a Task's plan or code by a model of another family.
---

# Second opinions and reviews by other models

## `pier consult`: ask an advisor

A channel's owner can give it up to 4 advisors: other models under short names. They apply in the channel, its threads, and the Tasks and Docs kept there; a direct conversation has none.

```bash
pier consult "Is a partial index the right fix here, or should the column be split? <the context they need>"
pier consult --advisor claude-opus "…"     # one by name (repeatable); without it, the channel's first
pier consult --all "…"                     # every advisor, each blind to the others
git diff | pier consult --file - "What did I miss in this change?"
```

- Use it on a hard call: a design with real trade-offs, a bug you cannot explain, a plan before you build it, or when a person asks you to (people cannot start one themselves). Not for what you can check yourself. An answer is advice: it replaces neither a review nor an approval.
- **An advisor sees only what you send**: no files, tools or anything of Pier. Write the question to stand on its own: the goal, what you found, the options you weigh, what you want back. At most 200,000 characters with its files, in 20 files.
- **Readers of this conversation see it**: an event names the advisors and the start of the question, and people can open the question and the answers. The text of `--file` goes to the advisors only. Do not send what the readers should not see.
- It waits for the answers, up to about 9 minutes: give your shell command that long. If it is cut off, `pier consult --panel <id>` picks it up. It exits 0 when at least one advisor answered.
- Asked again in the same conversation within 10 minutes, an advisor usually remembers what came before, so a follow-up can be short. After a failure, a stop or 100,000 tokens it starts a new session, and the output says so: then send the context again; `--new` does so on purpose.

## `pier task review`: review a Task's plan or code

From the Task's own session, an isolated model of a **different** family than the assignee's reviews once, with no tools and no chat identity:

```bash
pier task review T-42 --plan T-42:5      # a plan: a pinned message or a Doc (D-18)
pier task review T-42                    # committed code: base..HEAD of the Task's clean worktree
pier task review T-42 --pr 81            # or --commit a1b2c3d, --repo myapp
```

- End your turn after starting it: Pier posts one review card in the Task and wakes its assignee. It is refused with uncommitted files, no commits ahead of base, or a review already running (`TASK_CONFLICT`), and when no model of another family is available (`RUNNER_UNAVAILABLE`).
- It reads the diff and runs no tests. It is advisory: it does not replace a reviewer someone named or the owner's approval.
- Findings keep their IDs (`F1`, `F2`…) across rounds: the next review of the same plan, or of the same repository's code, is given the open ones, and closes one only with evidence and the complete material. A failed or cut-off review closes none.
- `pier task update T-42 --label review=pr` (from the Task's own session, or by a person) has Pier review the Task's pull request once for each new head or base; `--no-label review` stops it.
