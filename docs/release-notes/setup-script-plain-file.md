## Changed

- A repository's `.pier/worktree-setup` runs on its own in a new Task worktree only when it is an executable plain file at exactly that path and the same, byte for byte, as in the last commit of the main checkout. One that is reached through a link, or that git converts on checkout, as with Git LFS, is skipped, and the agent is told to read it and run it. Update each computer for this.
- A pull request from a fork that names a Task in a commit counts as that Task's only when your own GitHub account opened it.
