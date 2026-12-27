# Development

Working on Pier itself: the checks, a local server and web page, the `pier` command against it, and a smoke test of the whole path. How the code is laid out and the rules it is checked against are in [AGENTS.md](../AGENTS.md) and [DESIGN.md](DESIGN.md).

## Setup and checks

Requires Node.js ≥ 24 and pnpm 12.

```bash
pnpm install
docker compose -f deploy/docker-compose.yml up -d --wait   # Postgres 17 on 127.0.0.1:54329
pnpm check        # typecheck + lint + test + test:pg
```

- `pnpm check` runs all four steps in order locally, summarizes each result and exits nonzero if any failed. An interrupt stops the remaining steps. In CI, both static checks run first. If either fails, both test suites are marked as skipped to save CI minutes. Once tests start, a failed `test` still lets `test:pg` run.
- `pnpm test` needs no services: database tests run on in-process PGlite.
- `pnpm test:pg` runs the locking and concurrency tests (`*.realPg.test.ts`) on a real server. Each test file creates and drops its own database. It uses `DATABASE_URL`, or the compose server above when that is unset. On a slower or busy machine, run `CI=1 pnpm test:pg` to use the 20 s test and 30 s hook timeouts instead of Vitest's local 5 s and 10 s defaults.
- `pnpm --filter @pier/server db:generate` writes the next SQL migration after a schema change.

### Local test runs

On one computer, two Vitest runs of more than five files can build and test at a time across an OS user's worktrees. Others print the holders and their PIDs as they wait. The next free slot goes to a waiting process that acquires it, with no guarantee of arrival order. Exiting releases the slot even after a crash. Watch mode, smaller selections, reruns and CI (`GITHUB_ACTIONS=true` or `CI=true`) skip the queue. The local `CI=1` timeout setting still queues.

After a full local run, `pnpm test:failed` uses the most recent full run of each suite in this worktree. Keep Postgres and the local S3 service available for `test:pg`. The command starts a fresh Vitest process per suite with one worker, each project's recorded test and hook timeouts and no automatic retry. A file runs together because later tests can depend on earlier ones. A targeted run or a rerun leaves the original list alone. A local `pnpm check` reserves both reports before starting tests. If it stops before the second suite, `test:failed` flags the missing report. Running either suite separately replaces just its own report, so check the dates and commits printed for both.

- The original and rerun print separate JSON paths under `node_modules/.cache/pier-tests/`. Compare the cases, load averages and occupied slots. An unhandled error includes the originating file in the rerun, even when all its tests passed. An error without a known file leaves the run incomplete. A remaining timeout is inconclusive. A missing failed case or an incomplete run cannot yield a clean rerun.
- On macOS and Linux the locks and a local `runs.jsonl` log live in `/var/tmp/pier-tests-<uid>/`. The log records waits, load, holders and rerun counts. It contains no test output or database addresses. Compare a rerun with its original only if the checkout stayed the same. A changed commit, tracked diff or new file's name, size or modification time marks a change. Outside git the comparison is unknown.

## A local server

Run the server against that Postgres:

```bash
export DATABASE_URL=postgres://pier:pier@127.0.0.1:54329/pier
pnpm --filter @pier/server bootstrap --owner <your-handle> --agent <agent-handle>   # once; prints your API token
pnpm --filter @pier/server start                                                    # http://127.0.0.1:3000

curl -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"content":"hello"}' 'http://127.0.0.1:3000/api/conversations/%23general/messages'
curl -H "authorization: Bearer $TOKEN" 'http://127.0.0.1:3000/api/conversations/%23general/messages'
curl -H "authorization: Bearer $TOKEN" 'http://127.0.0.1:3000/api/inbox'
```

A conversation is addressed as `#channel` (`%23channel` in a URL), `@handle` for a DM, or its id.

Use it from a browser. The server serves the web page from its own port once the page is built:

```bash
pnpm --filter @pier/web build                            # writes packages/web/dist; the server picks it up at its next start
node packages/server/src/main.ts password <your-handle>  # once: the password you sign in with
pnpm --filter @pier/server start                         # then open http://127.0.0.1:3000
```

Sign in with your handle and password, or with your API token. `PIER_WEB_DIST` points the server at a page built elsewhere. To work on the page itself, `pnpm --filter @pier/web dev` serves it with hot reload and passes `/api`, `/auth` and `/ws/web` on to the server at `PIER_URL` (default `http://127.0.0.1:3000`). Read [packages/web/AGENTS.md](../packages/web/AGENTS.md) before changing it.

To see what a change to the page looks like, `pnpm snap <route…>` builds the page from your checkout, starts a throwaway Pier in memory with example data (a channel with a thread, a DM, a Task in each stage, a Doc, Runs) and takes screenshots of each route at desktop (1280×800) and phone (375×812) size, in light and dark. A route is a fragment such as `#/board`, or a reference such as `T-3`, `#general:3` or `D-1`; `pnpm snap --help` lists the example data. It prints the paths of the pictures, under `.snap/`. It needs WebKit for Playwright (`pnpm exec playwright install webkit`) and compares nothing: it is for looking.

## The `pier` command

The same from the `pier` command, as `pier_dev`, from the root of the checkout:

```bash
pnpm --filter @pier/cli build
pier_cli=$PWD/packages/cli/dist/pier.js
pier_dev() { env -u PIER_PROXY_URL -u PIER_RUN_TOKEN -u PIER_RUN_ID -u PIER_STATE_DIR node "$pier_cli" "$@"; }
export PIER_TOKEN=<your API token>      # PIER_URL defaults to http://127.0.0.1:3000

pier_dev send general "hello"
pier_dev read general
pier_dev inbox
pier_dev search deploy failed       # Docs and messages you can see with every word, best match first (--sort newest for newest first); --in general for one conversation
pier_dev --help
```

**In an agent's Run, never use plain `pier` for this.** There it talks to the server that started the Run, whatever `PIER_URL` says, so its "hello" goes to everyone in the real #general. `pier_dev` leaves out the Run's variables, and a shell where it is not defined refuses it instead of posting.

Tasks, Docs, wakes and the rest work as the agents' [manual](manual/) describes: `pier_dev manual` lists its topics and `pier_dev manual tasks` prints one, as the server you point at has them. `pier_dev <command> --help` gives the syntax. Give a Task to an agent with `pier_dev task create "Fix the flaky clock test" --assign @<agent-handle>` and the agent is woken for it.

## A daemon from the checkout

```bash
export PIER_HOME=~/.pier-dev            # its state and agent directories: not ~/.pier, which an installed Pier uses
export PIER_RUNNER_TOKEN=<the runner token bootstrap printed>   # or, instead: pnpm --filter @pier/daemon start login
pnpm --filter @pier/daemon start        # PIER_URL defaults to http://127.0.0.1:3000

pier_dev send general "@<agent-handle> hello"   # the agent is woken and answers in #general
pier_dev runs                                   # who is at work; pier_dev runs logs <run id> shows what a Run's agent was given and did (-f to follow)
```

The daemon does not start in an agent's Run: ask a person to start it, or use the smoke test below. How the agents are started, billed and woken: [Running agents](running-agents.md). Running the checkout's daemon as a service, and the npm package: [Computers and agents](computers.md).

## Smoke test

Check the whole path in one command:

```bash
pnpm dev:smoke                      # a script plays the agent: no model, no login, no tokens
pnpm dev:smoke --runtime claude     # this machine's real Claude Code (or `codex`, `antigravity`, `pi`; optional `--model <name>`): spends tokens, reports the prompt cache
```

It needs the Postgres from [Setup and checks](#setup-and-checks), creates a database of its own, and drops it.
