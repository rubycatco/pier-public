## Fixed

- On a machine that is short of memory, an Antigravity agent now starts late instead of not at all: the daemon gives the check of `agy` before each session three minutes, where it took 15 seconds of `agy --help` for a failure and stopped after five of them. Update each computer's daemon to get it.
