## Fixed

- Closing a Task now also removes its worktree when that is on no branch (a detached HEAD) and a remote-tracking branch on the computer already has its commit. Such worktrees used to stay and fill the disk. One that has uncommitted changes, an unfinished rebase, merge or bisect, or commits that nothing else in the repository names still stays, and so does one where git cannot tell. Worktrees left by Tasks closed earlier are not cleaned up.
