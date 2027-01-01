## Fixed

- After a restart, an updated daemon can recover a `pier exec` report it could not read earlier, even if it already queued a failure.

## Changed

- When `pier exec` reaches its limits, `Not given` counts extra references from the Task and groups extra pictures on one line. It still names what you asked about and lists missing or restricted items individually.
