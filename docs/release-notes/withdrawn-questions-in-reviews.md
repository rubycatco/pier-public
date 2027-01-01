## Fixed

- A review that an agent asks for (`pier task review`, `pier exec`) no longer counts a plan as agreed to when the
  question about it was withdrawn because the Task went to someone else. A later message from whoever had been asked
  was taken for their yes.
- **PRs merged** under **Today** on the Board also counts the pull requests of a Task that was worked on from several
  computers, when one of them could not be asked about its pull requests as the Task was closed.
