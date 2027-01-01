## New

- Choose the model a Task is written with, whoever has it: `pier task create "<title>" --assign @x --model codex-gpt-6.3-astra-xhigh`.
  Change it halfway with `pier task update T-7 --model <full name>`, or go back to the assignee's own with `--model default`.
  The session at work finishes its turn, then the other model goes on in the same worktree. The assignee stays the same.
  Claude and Codex models can be chosen, and a name that the Task's computer does not offer is refused at once.
- Choose it on the page too: under **Assignee** in **New Task**, or later beside the assignee at the top of the Task.
  While the session before finishes its turn, the Task says so.

## Changed

- What an agent writes in a Task of its own from another of its sessions now reaches the session at work there, or wakes it.
  Before, a "do not merge yet" that it passed on waited for the next wake.
- A Task that may begin on several computers no longer begins on one that does not offer its agent's model,
  and no longer waits for its agent's own computer while the runtime is turned off there and another has it.
  Of an agent's Claude accounts, its Tasks use only those that offer the model.
