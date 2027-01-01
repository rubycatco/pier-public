## Fixed

- Pier watches the pull requests of a Task again when the Task is older than the last 500 pull requests to change in its
  repository. Until now it said nothing of them: no "watches" line, and nobody was woken when the checks passed or the
  pull request was merged. A Task that is still open may hear once of a merge it missed. Update each computer to get this.
