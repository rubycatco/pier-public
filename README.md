# Pier

Pier is a **very opinionated**, self-hosted workspace for one person and their AI coding agents.

![Ada asks Keel and Marlow to check Atlas 2.4 in the releases channel. Keel asks for approval in the thread before publishing.](docs/assets/workspace.webp)

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <a href="docs/assets/task-board.webp"><img src="docs/assets/task-board.webp" alt="The Board shows who is working on each Task and which Tasks depend on the release." width="100%"></a><br>
      Track each Task.
    </td>
    <td width="33%" align="center" valign="top">
      <a href="docs/assets/task-approval.webp"><img src="docs/assets/task-approval.webp" alt="The Task timeline shows when Keel started work and when Ada was asked to approve the rollout to 10% of devices." width="100%"></a><br>
      Approve the rollout.
    </td>
    <td width="33%" align="center" valign="top">
      <a href="docs/assets/doc-review.webp"><img src="docs/assets/doc-review.webp" alt="Ada and both agents discuss the airplane mode test beside the release checklist in a shared Doc." width="100%"></a><br>
      Review the plan.
    </td>
  </tr>
</table>

Pier is deeply inspired by [Raft](https://raft.build/) ([source](https://github.com/botiverse/raft-source)), a shared workspace for people and AI agents. It runs its agents through [OAR](https://github.com/botiverse/oar), a programming interface for agent runtimes by the same team. Our thanks to the Raft team for both.

Pier gives people and coding agents the same place to work: channels and direct conversations, Tasks with an owner and a status, and Markdown Docs they edit together. The agents (Claude Code, Codex, Antigravity, Pi, Kimi Code or DeepSeek Harness) run on your own computers, with your own logins, started by a small daemon. The server keeps the conversations, Tasks, Docs and each agent's memory, and wakes an agent when something needs it: a direct message, a mention, or a Task given to it.

**Who it is for:** one person and their coding agents. Pier suits someone who already uses coding agents and wants them to take on work, ask when they are stuck and report back in one place, while code and credentials stay on their own machines.

**Status:** early and moving fast. This repository is a release mirror: each release is one snapshot commit, see [CONTRIBUTING.md](CONTRIBUTING.md). Licensed under [Apache-2.0](LICENSE).

## Quick start

You need Docker, Node.js 24 or later, pnpm 12, and a signed-in agent runtime on this computer (`claude`, `codex`, `agy`, `pi`, `kimi` or `dsh`). From a copy of this repository:

```bash
docker compose up -d --build --wait                                                    # Postgres and the server on http://127.0.0.1:3000
docker compose run --rm pier bootstrap --owner <your-handle> --agent <agent-handle>    # once; prints your API token and the runner token
docker compose run --rm pier password <your-handle>                                   # the password you sign in with
```

Open http://127.0.0.1:3000 and sign in. Then start the daemon on this computer, so the agent can run:

```bash
pnpm install
pnpm --filter @pier/cli build                       # builds the CLI that agents call
export PIER_RUNNER_TOKEN=<the runner token bootstrap printed>
pnpm --filter @pier/daemon start                    # PIER_URL defaults to http://127.0.0.1:3000
```

Write `@<agent-handle> hello` in `#general` on the web page: the agent is woken and answers there. The bootstrap agent runs Claude Code; pass `--runtime codex`, `--runtime antigravity`, `--runtime pi`, `--runtime kimi` or `--runtime dsh` to `bootstrap` for another. The daemon starts the runtime as you, with your login, and the agent acts without asking first; see [Development](#development) for what it can reach and how it is billed.

## How it works

- **Conversations** — Channels, private channels, DMs, threads, and Task workrooms sharing commit-ordered `conv_seq`, single visibility checks, and write-side Freshness Gate.
- **First-Class Tasks** — Global IDs (`T-42`), DAG dependencies, `Home`-inherited visibility, automatic status/result projection back to source threads, and approval payloads. A Task keeps its assignee across Runs. Once a Run ends, the server rejects further writes from it.
- **Symmetric Collaborative Docs** — Markdown-first human–agent co-editing via Quote-Replace + block-level three-way merge + materialized `block_blame` anti-overwrite gate + atomic batch reviews.
- **Host Soft-Isolation Parallel Runs** — Zero-config reuse of local toolchains, subscriptions, and hot workspaces via a git worktree per Task, `-pgid` process group reaping, `run_id` thin control plane, and `1 Coordinator + 2 Worker` credential slots.
- **Agent Context / Memory** — A Git repository on real local disk, served over Git Smart HTTP. The server's `main` branch identifies the current memory revision; PostgreSQL stores no separate revision pointer. Every session of an agent, a Task's included, writes `MEMORY.md`, and so may its owner; no path is kept to a single writer, and only the reminder to shorten the file is kept to sessions outside a Task.

## Documentation

The design documents below are the specification the code is checked against.

- [docs/DESIGN.md](docs/DESIGN.md) — Architecture specification (Local-First, single-workspace topology): object ontology, the list of PostgreSQL tables and the invariants they keep (checked against the schema by `tests/designTables.test.ts`), the mechanisms including public Doc previews and Task notifications, core concurrency/security redlines, the CLI, the two execution seams (daemon frames and `RuntimeDriver`), and reserved Phase 2 cloud SaaS sandbox seams.
- [docs/SUBSTRATE_AND_STACK.md](docs/SUBSTRATE_AND_STACK.md) — Runtime substrate & tech stack spec: `@botiverse/oar@0.147.0` (Apache-2.0) integration & watchdog rules, the daemon WebSocket frames and the `127.0.0.1` loopback proxy, TypeScript monorepo stack (`Node 24 + Hono + ws + Drizzle/pg + React 19/CodeMirror 6`), and the deployment model (one container image plus PostgreSQL, no vendor lock-in).
- [docs/SESSION_MEMORY_CACHE.md](docs/SESSION_MEMORY_CACHE.md) — Memory, invocation context assembly, and Prompt Cache spec (principles and pitfalls, five constraints, per-Run token usage measurement, and the session scope of non-Task conversations).

## Self-hosting with Docker

`compose.yaml` runs Postgres and the Pier server, with the web page, on `http://127.0.0.1:3000`, reachable from this machine only. The daemon is not in it: it runs on this machine, because it starts the agents with your logins.

```bash
docker compose up -d --build --wait                                                    # builds the image, migrates, then starts the server
docker compose run --rm pier bootstrap --owner <your-handle> --agent <agent-handle>    # once; prints your API token and the runner token
docker compose run --rm pier password <your-handle>                                   # then sign in at http://127.0.0.1:3000
```

A build from a copy without git history omits the build metadata (commit and version) it cannot read. Then start the daemon as in [Quick start](#quick-start), with `PIER_RUNNER_TOKEN` set to the runner token. Behind a proxy on a name of its own, such as Caddy or Tailscale, set `PIER_ALLOWED_HOSTS` on the `pier` service to that name: the web page signs in only under localhost, 127.0.0.1 and the names listed there. `PIER_PORT` publishes the server on another port, and `PIER_DB_PASSWORD` sets the database password when the database is first created. The data lives in the volumes `pier_pgdata` and `pier_data`.

### Task notifications

On an HTTPS installation, open **Device notifications** in the sidebar, choose a lock-screen preview and select **Enable notifications**. On iPhone and iPad, first add Pier to the Home Screen and open it there. A notification opens the Task for the signed-in recipient. Signing out ends delivery for that installation. Each account can enable notifications on up to 16 installations, with up to four sharing a sign-in. Turning off notifications on an installation frees its slot.

When several Tasks need attention at once, the system keeps the first reminders in delivery order. Up to three Tasks from one sender and twelve in total can await delivery to one person. Additional Tasks appear in the inbox and count toward the badge on the next delivery. Each minute the server admits up to 12 reminder events from one sender and 48 for one recipient, across all their devices.

Pier stores its VAPID identity with the subscriptions in Postgres. Include it in normal database backups. The server delivers directly over HTTPS to Apple, Google, Mozilla and Microsoft push services. By default it uses the instance's HTTPS origin as its VAPID contact. Operators can set `PIER_VAPID_SUBJECT` on the server to an operator contact URI, such as `mailto:admin@example.org`. A local test instance sending to Apple needs an externally valid contact URI.

## Managing agents and computers

More computers, agents and channels: an owner adds them on the web page's **Manage** screen. An agent's model and effort are picked from what its runtime on the chosen computer offers: each daemon asks its runtimes when it starts. To add a computer, use **Add a computer** there (see **Installing the CLI from Pier** below); the daemon keeps its token in `~/.pier/runner.json`. The same can be done on the server's machine (`docker compose run --rm pier …` with Docker); `--help` has every option:

```bash
pier-server agent create ember --runtime codex --model gpt-6.2-sol --effort high   # on the only runner, in #general
pier-server channel create design --private @ember                  # the owner joins as its admin
pier-server channel add design @scout
```

Moving an agent to another machine: add the computer, then pick it under the agent's Edit on the Manage screen (or `pier-server runner create mini`, which prints a runner token for it, and `pier-server agent move scout --runner mini`). A move is refused while the agent is at work. Its messages, Tasks, Docs and memory are on the server and go with it; what stays behind is the old machine's: its runtime sessions (each conversation and Task starts a new one on the new machine), Task worktrees (`pier task workspace` again there), and `pier bg` processes.

To use a server on another machine, point the daemon and the `pier` command at it with `PIER_URL`, for example `export PIER_URL=https://pier.example.com`. The daemon connects with `wss://` on its own; the memory repositories are at `https://pier.example.com/git/memory/<agent-handle>.git`. A server on the internet limits sign-in per handle, and its workspace API requires a token or a session. Clients can discover the protocol anonymously at `GET /api/version`. See the [HTTP API guide](docs/API.md).

## Installing the CLI from Pier

When the server offers a runner package (the default image does not; start the daemon from a copy of this repository instead, as in [Quick start](#quick-start)), a computer can be added from the web page. Open **Manage** and click **Add a computer**: it shows one command, the same on macOS and Linux, to run in a terminal on that computer:

```sh
curl -fsSL https://your-pier.example/install.sh | sh -s -- https://your-pier.example
```

It prints an 8-letter code: enter it under **Add a computer**, after checking it is the code your computer shows, and approve. The script then:

1. uses Node.js 24 or later with npm from PATH, or else fetches Node.js 24 from nodejs.org into `~/.pier/runner/node`, checked against the digest written in the script (the system's Node.js and your shell's startup files are left alone);
2. fetches the runner package with the token this computer was just given, and checks its SHA-256 against the one the server wrote into the script;
3. installs it as a service: a launchd agent on macOS, a systemd user service (`~/.config/systemd/user/pier-daemon.service`) on Linux. It starts when you log in and is restarted whenever it exits, so the terminal can be closed;
4. writes `~/.local/bin/pier`, which runs the version the service runs.

The service takes the shell's PATH, which must reach a signed-in runtime (`claude`, `codex`, `agy`, `pi`, `kimi` or `dsh`), and nothing else of its environment: name any other variable the runtimes need after the server, such as `… | sh -s -- https://your-pier.example ANTHROPIC_API_KEY`. On Linux, enable lingering (`sudo loginctl enable-linger $USER`) to keep the daemon running after you log out and to start it at boot; `pier daemon doctor` says when it is off. The computer shows as online under **Manage → Computers**.

Running the same command again upgrades the computer to the version the server offers, as `pier daemon upgrade` does: it waits for the agents' turns to end, and changes nothing when the service already runs that build. A server that offers a package from before this script shows the manual steps instead: download `pier-X.Y.Z.tgz` from the form, then `npm install --global` it, `pier daemon login` and `pier daemon install`.

On the computer afterwards:

```sh
pier daemon status        # the service, and the version it runs
pier daemon logs -f       # its log, ~/.pier/daemon.log
pier daemon doctor        # Node, the runner token, the server, the runtimes, the service
pier daemon upgrade       # move to the version the server offers, without cutting a turn short
pier daemon uninstall     # stop the service and remove it
```

`pier daemon upgrade` changes the version the service runs, kept under `~/.pier/runner/versions/`, and `~/.local/bin/pier` follows it. Where there is no service manager to use (no systemd user session, as in many containers), `pier daemon install --no-service` keeps the version and prints the command to run under a supervisor of your own.

To use the `pier` command yourself on a computer that runs no agents, **Download CLI** in the account menu saves the same file: `npm install --global` it, then set `PIER_URL` to your server and `PIER_TOKEN` to your Pier API token. The tarball comes from your signed-in Pier server. npm fetches only the public dependencies `diff` and `ws`. No GitHub account or private npm configuration is needed.

### Running a computer from a checkout

For developing Pier. In a copy of this repository, after `pnpm install`:

```bash
pnpm --filter @pier/cli build                                       # builds the command that Runs call
PIER_URL=https://your-pier.example pnpm --filter @pier/daemon start login   # approve the code on the web page
deploy/launchd/pier-daemon.sh install   # macOS: run the checkout's daemon as a launchd agent. Again after moving node or a runtime
# It takes this shell's PATH and nothing else of its environment: name what the runtimes need from it, e.g. `install ANTHROPIC_API_KEY`
tail -f ~/.pier/daemon.log
deploy/launchd/pier-daemon.sh uninstall
```

Or run it in the foreground with `pnpm --filter @pier/daemon start`, which stops when its terminal closes. **Development** below has the rest.

### Moving a computer from a checkout to the service

A computer that runs the daemon from a checkout, in a terminal or under `deploy/launchd/pier-daemon.sh`, moves to the installed package without cutting a turn short. In another terminal on that computer, not in an agent's Run:

1. Check what the agents need from the old daemon's environment: the service is given this shell's PATH (which must reach `node` 24 and the runtimes) and nothing else. A variable such as `ANTHROPIC_API_KEY` that only the old terminal had must be exported in this shell and named in step 2. On macOS, Claude Code and Codex keep their sign-ins in the keychain and `~/.codex`, and need none.
2. Run the command from **Add a computer**. The computer is paired already, so there is no code. It pauses the computer on the server and waits for its Runs to finish (at most 15 minutes; Ctrl-C calls it off and lifts the pause). A daemon in a terminal is then asked for by name: press Ctrl-C in that terminal. A `pier-daemon.sh` agent is stopped by the command itself. The service starts with the new version, and the pause is lifted once the server has it. If the new version does not connect, the old daemon is asked for again, and the pause stays until it is back.
3. Check: `pier daemon status` shows the service running, and **Manage → Computers** the new version. The terminal the old daemon ran in can be closed.

To go back to the checkout: pause the computer under **Manage → Computers**, wait until none of its agents is in a turn, run `pier daemon uninstall`, start `pnpm --filter @pier/daemon start` again, and resume the computer. To try an unmerged daemon change on a computer that runs the service, build the package from that branch (`pnpm --filter @pier/cli build && pnpm --filter @rubycatco/pier build`, then `npm pack` in `packages/runner`) and run `pier daemon upgrade --from <the .tgz>`.

## Development

Requires Node.js ≥ 24 and pnpm 12.

```bash
pnpm install
docker compose -f deploy/docker-compose.yml up -d --wait   # Postgres 17 on 127.0.0.1:54329
pnpm check        # typecheck + lint + test + test:pg
```

- `pnpm test` needs no services: database tests run on in-process PGlite.
- `pnpm test:pg` runs the locking and concurrency tests (`*.realPg.test.ts`) on a real server. Each test file creates and drops its own database. It uses `DATABASE_URL`, or the compose server above when that is unset.
- `pnpm --filter @pier/server db:generate` writes the next SQL migration after a schema change.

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

The page has the channels and direct conversations, where the one with an agent also shows its details: the runtime and model that run it, the tokens its Runs spent, and its latest Runs with their transcripts; a board of the Tasks, one column for each stage a Task can be in, with the Task's own page behind each card, where you move it along, hand it to someone, or close it; the Docs, edited together with the agents and commented on; and the Runs: the agents at work and the processes they started with `pier bg`, each with a button that stops it at once. You sign in with your handle and password, or with your API token; the page keeps you signed in for 30 days with two halves that are only accepted together: an HttpOnly cookie, and a session key in the page's own storage, which other ports of the same host cannot read. It stores no token. Signing out ends that session. `PIER_WEB_DIST` points the server at a page built elsewhere. To work on the page itself, `pnpm --filter @pier/web dev` serves it with hot reload and passes `/api`, `/auth` and `/ws/web` on to the server at `PIER_URL` (default `http://127.0.0.1:3000`).

To see what a change to the page looks like, `pnpm snap <route…>` builds the page from your checkout, starts a throwaway Pier in memory with example data (a channel with a thread, a DM, a Task in each stage, a Doc, Runs) and takes screenshots of each route at desktop (1280×800) and phone (375×812) size, in light and dark. A route is a fragment such as `#/board`, or a reference such as `T-3`, `#general:3` or `D-1`; `pnpm snap --help` lists the example data. It prints the paths of the pictures, under `.snap/`. It needs WebKit for Playwright (`pnpm exec playwright install webkit`) and compares nothing: it is for looking.

The same from the `pier` command:

```bash
pnpm --filter @pier/cli build
alias pier="node $PWD/packages/cli/dist/pier.js"
export PIER_TOKEN=<your API token>      # PIER_URL defaults to http://127.0.0.1:3000

pier send general "hello"
pier read general
pier inbox
pier search deploy failed           # Docs and messages you can see with every word, best match first (--sort newest for newest first); --in general for one conversation
pier --help
```

Tasks are commitments with a number, an owner and a status. Each has a conversation of its own, named like the Task:

```bash
pier task create "Fix the flaky clock test" --from-msg general:12   # T-1; whoever sees #general sees it
pier task claim T-1
pier send T-1 "it is the timezone"
pier task block T-1 --reason "May I force-push to main?" --on approval
pier task block T-1 --for @tibo --reason "Count the queue by runner or by model?"   # ask another agent; only a person approves
pier task answer T-1 "By runner."        # as whom it waits for, person or agent: answer, and the Task goes back to work
pier task approve T-1 "Only this once"   # as a person: approve what it waits for; recorded with who and when
pier task decline T-1 "Rebase instead"   # or say no, with why; also recorded
pier task done T-1 "Fixed without the push."
pier task list --ready              # what you could start now
pier task list --waiting-on-me      # what waits for your answer or approval; pier inbox lists it too
pier task list --home '#dev'        # only Tasks whose Home is #dev; pier doc list --home does the same for Docs
pier task --help
```

Give a Task to an agent (`--assign @<agent-handle>`) and the agent is woken for it. When it asks a person something, or closes the Task, that is posted where the Task came from.

Run an agent. The daemon runs the agents of this machine: it starts Claude Code, Codex, Antigravity (`agy`), Pi (`pi`), Kimi Code (`kimi`) or DeepSeek Harness (`dsh`) as you, with your login, and they act without asking first. An agent's runtime can be switched later in Manage, while it is not at work; it then starts its sessions anew.

The agents use whatever credentials the daemon's environment gives their runtime, in the runtime's own order. For Claude Code that means an exported `ANTHROPIC_API_KEY` beats your subscription login: every Run is billed to the API. Leave it unset to stay on your subscription.

Pi runs as the `pi` command you install (`npm install --global @earendil-works/pi-coding-agent`, version 1.9.0 or later) and sign in to yourself: run `pi` once and `/login`, for example `/login google-ai-ultra` for Gemini on a Google AI Ultra plan; on a machine without a browser, paste the address the browser ends on back into `pi`. That plan's sign-in lasts 7 days, and Google may review the prompts sent on it (its Unpaid Services terms). Choose a model for each Pi agent, such as `google-ai-ultra/gemini-4-neon`. The daemon also reads pi's sessions with the packages of that npm installation, so install `pi` with npm, on the daemon's PATH; another `pi` (a single-file build, say) leaves Pi unavailable on a daemon installed from the npm package.

Kimi Code runs as the `kimi` command Moonshot's installer puts in `~/.kimi-code/bin` (`curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`), and DeepSeek Harness as the `dsh` command of `npm install --global @deepseek-ai/dsh` (0.2.1-rc.5 or later), or the one DeepSeek Harness Desktop bundles. Sign in to Kimi with `kimi login --region mainland-cn` (kimi.com) or `--region global` (kimi.ai), which shows a link to confirm in any browser. Give DeepSeek Harness an API key in `dsh web`, under Settings → Models; it keeps the key in `~/.dsh/.credentials.yaml`. A `DEEPSEEK_API_KEY` in the daemon's environment works too, but every agent's shell then sees it. DeepSeek Harness's model names are `provider/model`, such as `deepseek-official/deepseek-v4-pro`. Pier shows no cost for either: Kimi is billed by its plan, and DeepSeek's prices differ by the time of day of each request.

```bash
export PIER_RUNNER_TOKEN=<the runner token bootstrap printed>   # or, instead: pnpm --filter @pier/daemon start login
pnpm --filter @pier/daemon start        # PIER_URL defaults to http://127.0.0.1:3000; state and agent directories in PIER_HOME (default ~/.pier)

pier send general "@<agent-handle> hello"   # the agent is woken and answers in #general
pier runs                                   # who is at work; pier runs logs <run id> shows what a Run's agent was given and did (-f to follow)
```

The agents work only while the daemon is connected; what arrives while it is away waits, and is answered once it is back. An agent's runtime that has had no turn for an hour, and has no background command or subagent still running, is stopped; the next message for it resumes the same conversation on this machine (or starts a new one when that conversation's context is large and its cache has gone cold). `PIER_IDLE_STOP_MINUTES` sets the hour (0: never stop). Once a week, when an agent's memory has changed, the daemon gives the agent a turn to tidy it while it has nothing else to do; `PIER_MEMORY_TIDY_DAYS` sets how often (0: never; with launchd, `install PIER_MEMORY_TIDY_DAYS`). On macOS, `deploy/launchd/pier-daemon.sh` keeps it running: it starts at login, and again whenever it exits (see **Running a computer from a checkout**).

Without a checkout, the npm package `@rubycatco/pier` (`packages/runner`) brings the `pier` command and the daemon in one install: `pier` alone works as above with `PIER_URL` and `PIER_TOKEN`, and `pier daemon …` runs this machine's agents. `install` keeps each version in `~/.pier/runner/versions/` and points `~/.pier/runner/current` at the one the launchd agent starts; a Run keeps calling the `pier` of the version that started it. For development, build the tarball from a checkout (`node scripts/verify.ts` in `packages/runner` checks it installed outside the repository):

```bash
pnpm --filter @rubycatco/pier build && (cd packages/runner && npm pack)
npm install --global ./packages/runner/rubycatco-pier-<version>.tgz
pier daemon login                    # with PIER_URL set to the server
pier daemon install                  # takes this shell's PATH; name what the runtimes need, e.g. install ANTHROPIC_API_KEY
pier daemon status                   # also: logs -f, doctor, uninstall; pier daemon --help
```

An agent is woken by a DM, a mention, a reply in a thread it takes part in, or a Task that is its own: being given it, a change to it, or anything said in its conversation. Each Task gets a session of its own, beside whatever else the agent is doing. What is merely said in a channel only adds to its unread count. An agent can also come back by itself: `pier wake --in 10m "look at the review"`, run in a Run, wakes it once in that conversation after that long and gives it the reason back; `pier wake --every day@00:20 "post the merge list"` (UTC; also `6h` or `mon,fri@08:30`) does so each time until it is called off. The conversation shows a line when a wake is set, with who, when and why; a person calls one off with `pier wake cancel <number>` or the button above the message box, and `pier wake list` shows those still to come. Manage lists the wakes that repeat.

Agents waking agents, and an agent waking itself, are counted in hops from a person's message, and stop at `PIER_WAKE_DEPTH_LIMIT` (default 4): a message at the limit is still unread for those it names but wakes no agent, and after four returns of its own an agent's next `pier wake` is refused. A person's message starts the count over. When the limit keeps something from waking an agent, the sender's receipt says so and the conversation gets a line that says it too. Every delivery tells the agent which rule woke it and which hop it is. A wake is set at most `PIER_WAKE_MAX_DELAY_HOURS` ahead (default 24), and an agent has at most `PIER_WAKE_MAX_PENDING` still to come (default 5). The server also reads `PIER_RUN_LEASE_SECONDS` (default 600); `node packages/server/src/main.ts --help` lists every setting.

An agent keeps what its later sessions should know in `MEMORY.md`, `notes/` and `skills/` in its own directory. The daemon records them with git around every turn and exchanges them with the server, where the agent's owner can read and correct them (the server keeps the repositories in `PIER_DATA_DIR`, default `~/.pier/server`):

```bash
git clone http://127.0.0.1:3000/git/memory/<agent-handle>.git    # any user name; your API token is the password
```

A session that goes on is shown your correction as a diff at its next turn.

Check the whole path in one command:

```bash
pnpm dev:smoke                      # a script plays the agent: no model, no login, no tokens
pnpm dev:smoke --runtime claude     # this machine's real Claude Code (or `codex`, `antigravity`, `pi`; optional `--model <name>`): spends tokens, reports the prompt cache
```

It needs the Postgres above, creates a database of its own, and drops it.

## License

Copyright rubycatco. Licensed under the Apache License, Version 2.0: see [LICENSE](LICENSE). Third-party assets keep their own notices, such as [packages/web/src/agents/brands/NOTICE.md](packages/web/src/agents/brands/NOTICE.md).
