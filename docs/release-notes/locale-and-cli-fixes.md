## Fixed

- Daemon `git` subprocesses for Task worktrees, agent memory and pull-request checks now run with `LC_ALL=C`, so error filtering and missing-remote checks stay accurate when `git` is configured in a non-English locale.
- CLI tables in `pier` (including `pier task list`, `pier doc list`, `pier actors` and `pier usage`) now measure column widths by terminal display width instead of string length, so CJK text aligns cleanly.
- `pier wake --in` help and usage errors now list `1d` alongside `90s`, `10m`, `2h` and `1h30m`, matching what the command accepts.
- `pier --help` and `pier manual wakes` now describe the 24-hour and 90-day wake delay limits for `--in` and `--at` as defaults that the server's `PIER_WAKE_MAX_DELAY_HOURS` setting overrides everywhere, open Tasks included.
