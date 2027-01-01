## Before you upgrade

- A Task that an agent has begun in a worktree now stays on that computer when you move the agent to another one, and waits while that computer is away. Before, it began again on the new computer, without what was not pushed. To have it go on elsewhere, have the agent push its branch and make another Task that names the branch.

## Changed

- A Task whose worktree is on one computer cannot be given to an agent of another computer that could not go on with it there: the computer does not share new Tasks, or lacks its runtime or the repository. Pier refuses and says why, and whoever had the Task keeps it. Before, the other agent began again from nothing.
- A computer that an agent works on for such a Task, though it is no longer its own, can read and save the agent's memory: while it works there, and for 7 days after the last time it did.

## New

- A new Claude or Codex Task can start on another of your computers when its agent's own is busy. Under **Computers**, open a computer and turn on **Share new Tasks with other computers**. It needs two computers that share and that list the same repository in `~/.pier/task-repos.json`, and the page says what is missing. It is off until you turn it on. A computer that takes such a Task can read and change that agent's memory.
