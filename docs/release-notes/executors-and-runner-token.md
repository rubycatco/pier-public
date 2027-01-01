## Before you upgrade

- On a Mac whose daemon you start with `PIER_RUNNER_TOKEN` set, as the service on a first Mac is, let models that agents
  called with `pier exec` finish before you upgrade it.

## Changed

- A computer whose daemon is started with `PIER_RUNNER_TOKEN` set offers no models to `pier exec`. Its agents work as before.
  To call models there, pair the Mac instead: "Executors: models that agents call once" in `docs/running-agents.md` has the
  steps. Computers paired with a code, by the install command or `pier daemon login`, need nothing.
