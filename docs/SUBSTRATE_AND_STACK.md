# Pier Substrate, OAR Integration, Technology Stack, and Deployment Without Vendor Lock-In

> **Status**: Phase 1 engineering specification (companion to [DESIGN.md](DESIGN.md)).

---

## 1. Runtime host: `@botiverse/oar@0.147.0`, used as is

### 1.1 Why Pier builds on OAR, and how it is contained
- **License**: the npm package `@botiverse/oar@0.147.0` ships a `LICENSE` and `NOTICE` under plain **Apache-2.0**. Only the icons in `assets/brands/` carry third-party trademark notices; Pier draws its own icons or attributes them as required.
- **Engineering return**: Pier does not write a driver for each agent CLI. One adapter file drives the runtimes Pier supports, Claude Code (`claude`), Codex (`codex`) and Antigravity (`agy`), out of the many OAR implements. OAR brings installation detection, model listing, refusal of unsupported session options (`refusedSessionOptions`), a typed event stream, and `@botiverse/oar/testing` (`scriptedRuntime`), with which the daemon's state machine is tested with no real CLI and no tokens.
- **Isolation**: the version is pinned exactly (`"@botiverse/oar": "0.147.0"` in `packages/daemon/package.json`). **No OAR type or value may leave `packages/daemon/src/runtime/oarAdapter.ts`.** The rest of the daemon and the server protocol see only Pier's own types in `packages/daemon/src/runtime/runtimeSession.ts` (`RuntimeDriver`, `RuntimeSession`, `RuntimeEvent`). `tests/architecture.test.ts` enforces that `@botiverse/oar` appears only under `packages/daemon/src/runtime/` (the adapter, and the test helper `testing.ts` that wraps `scriptedRuntime`).

### 1.2 Six rules for using OAR
1. **Import adapter subpaths on demand, and remove the heavy optional dependencies**:
   - Never import the root entry `@botiverse/oar`: it loads every adapter at once (about 49 MB of heap). The daemon loads only the runtime it needs, with a dynamic `import()` of `@botiverse/oar/runtimes/claude`, `@botiverse/oar/runtimes/codex` or `@botiverse/oar/runtimes/antigravity` (1–2.4 MB each). Types come from `@botiverse/oar/browser`. `tests/architecture.test.ts` rejects the root entry.
   - `pnpm-workspace.yaml` removes OAR's **three** optional dependencies, which Pier never loads, with `overrides`:
     ```yaml
     overrides:
       "@botiverse/oar>@botiverse/bottega": "-"
       "@botiverse/oar>@earendil-works/pi-coding-agent": "-"
       "@botiverse/oar>@earendil-works/pi-ai": "-"
     ```
     With all three removed, OAR installs as about 25 packages instead of several hundred, and `runtimes/claude`, `runtimes/codex` and `testing` still import. `ignoredOptionalDependencies` does not work for this on pnpm 12.0.0 (the setting is written to the lockfile and the packages are still installed). The same file lists `@botiverse/oar@0.147.0` under `minimumReleaseAgeExclude`, so that pnpm does not hold back the pinned version.
2. **Never build the daemon as a Node SEA or a Bun single-file executable**:
   - OAR's process watchdog (`host-watchdog.js`) starts a small guard process with `process.execPath -e`, manages the runtime in its own process group (`detached: true`), and kills the whole group when the daemon dies (even by `kill -9`), because the guard's stdin pipe reaches EOF.
   - In a single-file executable, `nodeEvalExecutable()` returns `null` and the watchdog is **silently disabled**, which leaks orphan processes. **The Pier daemon must run on standard Node.js 24 or later.** Bundling the daemon into JavaScript files that standard `node` runs is fine: the npm package in `packages/runner` does this, and its build keeps OAR out of npm's dependency list so that the optional dependencies are not installed.
3. **OAR exposes no PIDs, so Pier ends a Run with `dispose()` and then a sweep by `PIER_RUN_ID`**:
   - OAR never exposes a child process PID, and its environment-based process-tree cleanup works only on Linux `/proc`.
   - Pier puts the non-secret marker `PIER_RUN_ID=<run_id>` into the environment of every Run's processes. `~/.pier/active-runs.json` records only the ids of Runs whose processes the daemon started and has not yet cleaned up. When a Run is fenced (`409 LEASE_FENCED`), stopped by a person, or left behind by a daemon that crashed:
     1. `await session.dispose()` first, which kills the runtime's process group through OAR;
     2. then a sweep by `PIER_RUN_ID=<run_id>` kills any process that left the group, such as one started with `setsid` or `nohup` (`packages/daemon/src/runs/processSweep.ts`). On Linux it reads `/proc/*/environ`; on macOS it runs `ps eww -ax -o pid=,command=`. It cannot find a process started with a cleared environment (`env -i`) or owned by another user.
   - Long-lived processes started with `pier bg <name> [--cwd <dir>] -- <command...>` (such as a dev server) do not go through OAR. The daemon starts each with `spawn(..., { detached: true })` in its own process group, with the daemon's environment minus every `PIER_*` variable (so the sweep does not find it and it cannot act in Pier), and records the pid (the process group id) and its start time from `ps -o lstart=` in `~/.pier/bg/bg.json`. The start time keeps a restarted daemon from mistaking a new process that reused a pid for one of its own.
4. **Leave Claude Code's environment isolation to OAR's own mechanisms**:
   - **Do not strip `CLAUDE_CODE_*` variables yourself.** OAR's `claudeSessionEnv` (`dist/runtimes/claude/environment.js`) already removes the markers of a parent Claude Code session (including `CLAUDECODE` and `CLAUDE_CODE_SESSION_ID`) and deliberately keeps configuration variables. Stripping by prefix would remove configuration too.
   - **Keep the machine owner's personal configuration out of agent sessions.** Where the runtime accepts it, the adapter passes `SessionOptions.userConfiguration: { exclude: ["instructions", "mcp"] }` on every open, resume included; logins and settings stay. Excluding `instructions` makes OAR set `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` and leave out the user-level `CLAUDE.md`, so that Claude Code does not keep a second memory under `~/.claude/projects/` next to the agent's Pier `MEMORY.md`. Without the exclusion, the owner's own `CLAUDE.md` and MCP servers would enter every agent session: behaviour would differ from machine to machine, the base cost of a cold start would grow, and the system prompt would no longer be byte-for-byte stable. Claude Code supports this option; Codex and Antigravity refuse it, so their sessions still get the owner's personal configuration.
   - For Claude Code, the adapter sets `CLAUDE_CODE_ENTRYPOINT=pier` through `SessionOptions.env`. Public measurements show that requests labelled `sdk-*` use up a subscription's five-hour limit roughly 1.6–2.9 times faster, while a caller's own name behaves like `cli` (Anthropic does not document this). The reasons for keeping it, and the risk, are in [DESIGN.md](DESIGN.md) §8.
5. **State the host permission boundary**: OAR's background sessions run without confirmation by default (`--dangerously-skip-permissions` for Claude Code, `danger-full-access` for Codex), and Pier passes no permission mode, so an agent acts as the machine's user without asking. The README must say so. For Claude Code the daemon also turns off a list of tools Pier replaces or forbids (`disallowedTools`, from `packages/daemon/src/runtime/deniedTools.ts`); this selects tools and is not a sandbox.
6. **Upgrades go through a gate**: OAR releases very often, and the host CLIs update themselves weekly, so a pinned adapter is what breaks first. The exact pin stays. An upgrade must first pass the smoke check against the real runtimes (`pnpm dev:smoke --runtime claude`, `--runtime codex`, and `--runtime antigravity` where used).

---

## 2. Substrate: communication, the proxy, and stability

### 2.1 Daemon ↔ server: JSON frames over a WebSocket
- The server uses plain `ws` (`noServer: true`, on the upgrade of `/daemon/connect` of the main HTTP server). The daemon authenticates with a Bearer `runner_token` (256 random bits; the database stores its SHA-256). A new connection from the same runner replaces the old one (close code 4001; frames on the old connection are ignored from then on). **Each side sends `ping` every 15 s** and drops a connection from which it has heard nothing for three intervals. After a disconnection the daemon reconnects with doubling backoff, from 0.5 s up to 15 s. A frame may be at most 1 MB.
- Types are in `packages/shared/src/protocol/daemonFrames.ts` (and `runtimeUsage.ts` for the usage frames); Zod validation is in `@pier/shared/core`. `runner:ready` carries `protocols` (the versions in `RUNNER_PROTOCOLS`); a daemon and a server with no version in common do not work together, and the server gives that daemon no work. An ability one side may lack within a version is announced in `features` instead (for example `task_prs`).

| Direction | Frame type | Key payload and meaning |
|---|---|---|
| **Server → daemon** | `runner:welcome` | `live_run_ids, pause?`: answers `runner:ready`. Any Run the daemon has that is not listed has been ended by the server and is stopped at once. `pause` is set while the runner is paused |
| | `runner:paused` / `runner:resumed` | `pause { id, reason, by['upgrade' \| 'owner'], since }`: the server gives the runner no new work (no Run is started, nothing is delivered) until the pause is lifted. Set by the daemon's own upgrade (`pier daemon upgrade`) or by an owner; kept across reconnects and server restarts |
| | `run:start` | `run_id, agent_handle, runtime, model?, effort?, resume?, task_ref?`: prepares a Run; the runtime starts with the first `run:deliver`. `resume` is the runtime session of an earlier Run of the same agent in the same conversation. `task_ref` names the Task the Run works on |
| | `run:deliver` | `run_id, mode['inline' \| 'notice'], urgent, text, seen[], delivery_seq?, guide?`. `inline` carries the messages and always reaches the agent; `notice` is a one-line `[Pier inbox notice]`, and only one is passed on while the agent has not acted on an earlier one (unless `urgent`). `seen` lists which messages the text showed, so the daemon's loopback proxy can answer the Freshness Gate (see [SESSION_MEMORY_CACHE.md](SESSION_MEMORY_CACHE.md)). Only `inline` carries `delivery_seq`, larger on each later delivery of the same Run; the daemon uses it to report which deliveries arrived and which turn got which. `guide` (on `inline` only) is the Doc bound to the conversation's channel, or null |
| | `run:stop` | `run_id, reason['requested' \| 'ended']`. `ended`: the server has already ended the Run, and nothing more from it is accepted |
| | `run:logs_request` | `request_id, run_id, after?`: asks for a page of the Run's transcript, which the daemon keeps on its machine |
| | `run:side_question` | `request_id, run_id, question`: asks the Run's agent one question from a throwaway copy of its conversation; the Run itself is not interrupted |
| | `task:prs_request` | `request_id, task_ref, workspaces[], links[], since?`: which of a Task's pull requests are open and which merged, read by the daemon (which holds the worktrees and `gh`) |
| | `workspace:settle` | `task_ref, repo_path, path`: the Task is closed; remove its worktree unless something in it would be lost. Repeated until answered |
| | `runtime:usage_request` / `runtime:limit_reset` | Read a runtime's account usage on this machine; spend a limit reset (Codex) |
| | `bg:stop` | `id`: stops one `pier bg` process on this machine (its whole process group) |
| **Daemon → server** | `runner:ready` | `runner_version, active_run_ids, received_through?, background?, run_activities?, features?, protocols?, build_sha?`. Sent after every connection. A Run the server thinks is live on this machine and that is not listed is lost and set to `failed`. `received_through` gives, per Run, the `delivery_seq` of the last `inline` delivery that arrived (0 if none); if the server sent a later one, it was lost with a connection, and the Run is set to `failed` (not counted against the agent's failures) so that the next Run delivers the messages again. `background` lists the `pier bg` processes on this machine |
| | `runner:models` | `runtimes`: the models each runtime on the machine offers now, or why it lists none |
| | `run:event` | `run_id, summary?, last_activity_at?`: the Run is alive; renews its lease. Every 20 s; during a turn only when the runtime has reported something new. May carry a one-line summary of what the agent is doing |
| | `run:turn_start` | `run_id, turn_seq?`: a turn of the Run began; always sent before that turn's `run:turn_end`. The server may not know of the turn: it can be begun by a notice, by input the runtime had queued, or by the daemon itself (for example to ask the agent to trim `MEMORY.md`). An `idle` Run goes back to `running` and takes a runtime concurrency slot again |
| | `run:received` | `run_id, message_ids, delivery_seq?`: the runtime took an inline delivery into a turn. Used only for the read receipts people see |
| | `run:turn_end` | `run_id, outcome['ok' \| 'error' \| 'aborted'], error_class?, reason?, resets_at?, limit_type?, runtime_session_id?, usage, by_model?, model?, delivered_through?, turn_seq?, context_tokens?, ended_at?`. `usage` is the Run's running total of four token counts; a newer daemon adds `input` (all input) and `unreported` (cache counts the runtime did not report, whose 0 means "unknown"), and an older server drops both. `by_model` is the root agent's running total split by the model the runtime named, `model` the model it named last, and `turn_seq` the turn's number within the Run (the same as in `run:turn_start`, counted on across runtime sessions); the server stores one cumulative snapshot per `(run_id, turn_seq)`. `resets_at` and `limit_type` describe a `quota` error. `context_tokens` is the size of the context of `runtime_session_id` at the end of the turn, as the runtime reports it (null when unknown, as after a compaction), and `ended_at` is when the turn ended by the daemon's clock; both are repeated unchanged when the frame is sent again, and the server uses them to decide whether the next Run continues this session (see [SESSION_MEMORY_CACHE.md](SESSION_MEMORY_CACHE.md) §4, item 4). `delivered_through` is the `delivery_seq` of the last `inline` delivery this turn or an earlier one received. The server confirms only up to there; a later delivery (which reached the daemon as the turn was ending and began a turn of its own) stays in `pending_deliveries`, and the Run stays `running` until that turn's `run:turn_end` |
| | `run:stopped` | `run_id, reason['requested' \| 'fenced' \| 'idle' \| 'failed' \| 'unknown'], usage?, by_model?, model?`: the Run's processes are gone |
| | `run:logs` | `request_id, first, entries, total`: answers `run:logs_request` |
| | `run:side_answer` | `request_id, outcome, answer?, truncated?, reason?, usage?`: answers `run:side_question` |
| | `task:prs` | `request_id, open_prs, error?, merged_prs?, merged_error?`: answers `task:prs_request` |
| | `workspace:settled` | `task_ref, path, outcome['removed' \| 'kept'], reason?`: what became of the worktree |
| | `runtime:usage` / `runtime:limit_reset_result` | Answers to the two runtime account requests |
| | `runner:draining` | The daemon is shutting down: give it no new Runs |
| | `bg:snapshot` | `processes`: the whole table of `pier bg` processes on this machine, sent whenever one starts, stops or exits |
| **Both** | `ping` / `pong` | 15 s keepalive |

**Lost frames**: frames on this connection are not acknowledged one by one. A frame written to a connection that is going down may never arrive, and neither side sees an error. In the server → daemon direction, `received_through` reveals lost deliveries. In the daemon → server direction, `run:turn_start`, `run:turn_end` and `run:stopped` are kept (the latest of each kind per Run) and sent again at the start of every later connection, before `runner:ready`, until the server has answered that connection's `runner:ready` with `runner:welcome`. The server reads frames in order, so a welcome means it has read everything sent before the ready. The server must therefore handle repeats of these frames harmlessly: `delivered_through` makes a repeated `run:turn_end` confirm only what was already confirmed, and a Run that has already ended only records usage from any frame it receives.

### 2.2 The `127.0.0.1` loopback proxy and the `PATH` wrapper
- On start, the daemon runs a local HTTP proxy on `127.0.0.1:0` (`packages/daemon/src/proxy/runProxy.ts`). For each Run it writes `~/.pier/runs/<run_id>/bin/pier` and puts that directory first on the `PATH` of the Run's processes. The Run's processes never hold the `runner_token`: they reach the server only through `PIER_PROXY_URL` with a per-Run `PIER_RUN_TOKEN`, which works only at the proxy and stops working when the Run is forgotten. Every inherited `PIER_*` variable is dropped from a Run's environment, so the daemon's runner token and its owner's API token never reach an agent.
- **Three details that must hold** (`packages/daemon/src/runs/runDirectory.ts`):
  1. **`NO_PROXY` against proxy hijacking**: `127.0.0.1,localhost,::1` are merged into the Run's `NO_PROXY` and `no_proxy`, so that a proxy configured on the machine (Clash, Surge, a corporate proxy) does not swallow requests to the loopback address.
  2. **No identity mix-ups across Runs**: the generated `pier` wrapper has its Run's id written into it and refuses to run when the caller's `PIER_RUN_ID` differs. This guards against mix-ups, such as a shell that inherited another Run's `PATH`, not against a hostile process: every Run on a machine runs as the same OS user.
  3. **The single point for observation and fencing**: the proxy swaps the Run's token for the `runner_token`, adds `x-pier-run-id`, and attaches what the Run has seen of the conversation it writes to (`x-pier-seen-seq`, the contiguous high-water mark, and `x-pier-seen-msg-ids`, the individual later messages). It learns this by watching the Run's own reads and the deliveries the server made. The high-water mark moves only over messages that continue from it: a page that starts further on, a sparse `@` mention, or a truncated thread is remembered message by message and never advances it (`packages/daemon/src/proxy/seenCursors.ts`). On the server's `409 LEASE_FENCED` the proxy marks the Run fenced and triggers `session.dispose()` plus the `PIER_RUN_ID` sweep.
- Requests under `/local/` are not forwarded: they ask the daemon for something on this machine (for example `pier bg`, at `/local/bg/start|stop|list`).

### 2.3 Three safety valves in the daemon
1. **One pending notice per Run (coalescing)**: each Run's session keeps one flag in memory, `unreadNoticePending`. While a turn is running and the agent has already been handed a notice it has not acted on (the proxy has not seen it read its conversations), further non-urgent deliveries into that turn are folded away. This keeps a busy conversation from flooding a running turn with steering input, which would wreck Codex's long-running context. While the runtime compacts its context nothing is sent; input is held and handed over as one input when the compaction ends. Only an `urgent` delivery (a person's direct `@mention`) or `run:stop` goes through.
2. **No local loop on refused input**: when OAR's `session.prompt` or `deliver` is rejected for a reason a new session might cure, the daemon reopens the session and retries **once** (`packages/daemon/src/runs/runSession.ts`). If that fails too, it reports `run:turn_end` with `outcome: "error"` at once, and the server's per-agent backoff (`actors.consecutive_failures`, in PostgreSQL) takes over.
3. **Idle processes are stopped after 60 minutes (all runtimes)**: a live `codex app-server` refreshes a model catalogue of about 0.66 MB every 270 s (about 6.4 GB a month for one idle agent), and since each agent has one Run per conversation, idle processes grow with the number of conversations. A Run that has been quiet for 60 minutes after its last turn, with no input on its way and no task or sub-agent of the runtime's own still running, is stopped (`run:stopped` with reason `idle`); the next wake resumes the runtime session. The limit is set with `PIER_IDLE_STOP_MINUTES` on the daemon (0 means never). The other rules for session lifetime, memory injection, and prompt caching are in [SESSION_MEMORY_CACHE.md](SESSION_MEMORY_CACHE.md).

### 2.4 The web real-time layer, and recovery when either side restarts
- **No Socket.IO**: each message gets the conversation's next `conv_seq` while a per-conversation `pg_advisory_xact_lock` is held until the transaction commits, so no reader ever sees sequence n + 1 before n (`packages/server/src/messages/appendMessage.ts`). The web client uses a plain WebSocket (`/ws/web`) for small change notifications and, after reconnecting, fetches what it missed over HTTP by `conv_seq` (`GET /api/conversations/:target/messages?after=<seq>&peek=true`; `peek=true` leaves the reader's read cursor where it is).
  - The first frame on a connection is `{ type: "auth", token?, session_key? }` (an API token, or the page's half of its sign-in, whose other half is the cookie); the server answers `ready`. A refused token closes the connection with code `4401`. Events say only that something changed, never what, and the page fetches the content over HTTP, so visibility is decided in one place only: `conv:updated { conversation_id }` and `conv:receipts { conversation_id }` and `channel:renamed { conversation_id }` (sent only to actors who can see the conversation), `run:status`, `task:updated`, `doc:updated`, `actors:updated`, `channels:updated`, `inbox:updated`, and `trace:new` (owners only). Events missed while disconnected are not replayed: the page fetches everything again on every `ready`. Frame definitions are in `packages/shared/src/protocol/webEvents.ts`.
- **Server restart**: daemons reconnect within seconds and send `runner:ready` with their `active_run_ids`. The server checks them against the `runs` table: Runs that are still live continue, Runs the daemon did not list are set to `failed`, and the `live_run_ids` in `runner:welcome` tell the daemon which of its Runs to stop. A Run whose daemon reports nothing for the lease time (`PIER_RUN_LEASE_SECONDS`, default 600) is ended, and any later write from it gets `409 LEASE_FENCED`. The per-agent wake backoff is in PostgreSQL and survives the restart.
- **Daemon crash and restart**: the first thing the new daemon does is sweep the processes of the Runs left in `active-runs.json` by their `PIER_RUN_ID`, then it reconnects and reports only the Runs it actually runs. The server sets the Runs it no longer has to `failed`, and their conversations are delivered to new Runs. A Task's worktree stays on the machine as it was; it is removed only when the Task is closed and nothing in it would be lost (`workspace:settle`).

---

## 3. Phase 1 technology stack (a TypeScript monorepo)

### 3.1 Monorepo layout
```text
pier/
├── packages/
│   ├── shared/     # Two entries: @pier/shared/protocol (plain types and constants, no dependencies; for the CLI and the web page) and @pier/shared/core (Zod schemas)
│   ├── server/     # Hono + ws + Drizzle/pg + Git Smart HTTP (agent memory) + static hosting of web/dist; Node runs the .ts sources directly
│   ├── daemon/     # Standard Node 24 process + @botiverse/oar@0.147.0 adapter (src/runtime/) + 127.0.0.1 proxy + Run supervision
│   ├── cli/        # Node's parseArgs + native fetch; tsdown builds one dependency-free ESM file (cold start < 50 ms)
│   ├── runner/     # The npm package for a machine: the pier command and the daemon, built with tsdown
│   └── web/        # React 19 + Vite SPA + Tailwind v4 + CodeMirror 6
├── deploy/
│   └── docker-compose.yml  # Development and real-service tests only: Postgres and a local S3 server
├── tests/                  # Architecture boundary tests, web tests, and end-to-end tests (tests/e2e, pnpm dev:smoke)
├── Dockerfile              # Multi-stage build: web/dist plus the server sources (Node runs .ts directly) in one OCI image
├── compose.yaml            # Self-hosting on one machine: Postgres + migrations + Pier server; the daemon runs on the host
└── pnpm-workspace.yaml     # overrides remove OAR's three heavy optional dependencies (see §1.2, rule 1)
```

Boundaries enforced by `tests/architecture.test.ts`: `@botiverse/oar` appears only under `packages/daemon/src/runtime/` and never as the root entry; `packages/shared/src/protocol/` imports nothing outside itself; the CLI and the web page import only `@pier/shared/protocol` (the core entry would bring Zod into every CLI start and every browser).

### 3.2 Technology matrix

| Layer | Choice | Reasons and hard rules |
|---|---|---|
| **Runtime and language** | **Node.js ≥ 24 + TypeScript (strict, ESM)** | Standard Node is required for OAR's watchdog (no SEA or Bun single-file executables). One language across the stack, so the protocol cannot drift. The lower bound comes from OAR's `engines.node: ">=24.0.0"`; Pier does not pin 24 exactly. Server and daemon run their `.ts` sources directly on Node |
| **Tooling** | **pnpm 12 workspace + tsdown + Vitest + Oxlint + Knip** | A handful of packages needs no heavy build orchestration. `tsdown` builds the CLI as one file to keep its start under 50 ms; Oxlint lints in milliseconds; Knip finds unused files, exports and dependencies |
| **HTTP + WebSocket** | **Hono (`@hono/node-server`) + `ws`** | One `http.Server` serves REST, `/daemon/connect`, `/ws/web`, the agents' memory repositories over Git Smart HTTP, and the static SPA |
| **Database** | **PostgreSQL (17 in the compose files) + Drizzle ORM + `pg`** | Two handle types: `DbPool` draws connections from the pool and `DbTx` is an open transaction. Every function that writes, or reads under a lock, takes `tx: DbTx` and nothing else, so code inside a transaction cannot ask the pool for a second connection, which is how a pool deadlocks against itself |
| **Contract validation** | **Zod v4** | HTTP DTOs, WebSocket frames, and configuration are validated the same way |
| **Doc blocks and merging** | **`unified` + `remark-parse` + `remark-gfm`; a block-level three-way merge of Pier's own** | **Never split on `\n\n`** (that cuts fenced code blocks and lists apart). Blocks are cut from the Markdown syntax tree at the source offsets of its nodes (lists and tables one level further: an item or a row each), each block's text is hashed with `sha1`, and the original text is kept exactly as written (`packages/server/src/docs/blocks.ts`, `merge.ts`) |
| **Attachments** | **Local disk, or an S3-compatible bucket (`@aws-sdk/client-s3`)** | Disk by default; a bucket when `BUCKET_NAME` is set (see §4.1) |
| **Push notifications** | **`web-push`** | Standard Web Push with VAPID keys; no vendor push service |
| **CLI** | **Node's built-in `parseArgs` + native `fetch`** | Depends only on `@pier/shared/protocol`; `tsdown` builds one dependency-free file, keeping the cold start under 50 ms |
| **Web front end** | **React 19 + Vite + Tailwind v4 + TanStack Query + Base UI + CodeMirror 6 + `react-markdown` + `remark-gfm` + `rehype-sanitize`** | CodeMirror 6 edits the plain Markdown. `rehype-sanitize` blocks XSS such as `javascript:` links. Mermaid diagrams are drawn (with Pele) inside an `<iframe sandbox="allow-scripts" srcdoc>` without `allow-same-origin` |
| **Two-speed tests** | **Everyday: `@electric-sql/pglite` + `@botiverse/oar/testing`. Red lines: a real PostgreSQL (`*.realPg.test.ts`) and a local S3 server (`*.realS3.test.ts`)** | `pnpm test` needs no Docker and no tokens. `pnpm test:pg` runs the locking, concurrency, and fencing tests and the end-to-end tests against real multi-connection PostgreSQL, using `DATABASE_URL` or the servers from `deploy/docker-compose.yml` |

---

## 4. Deployment without vendor lock-in

> **Status**: Phase 1 is built for a single owner: server, PostgreSQL and daemon can run on one machine, and the documented path is Docker Compose (`compose.yaml`). The same image runs on any container host. The 12-factor rules in §4.1 and the operational contract in §4.3 (`/healthz`, `/readyz`, `SIGTERM` draining, the 15 s heartbeat) apply on a single machine as well.

### 4.1 Rules against lock-in
1. **No platform SDK in the code**: the server follows the 12-factor container model and reads only plain environment variables: `DATABASE_URL`, `PORT` (default 3000), `HOST` (default `127.0.0.1`; the image sets `0.0.0.0`), `PIER_DATA_DIR`, `PIER_ALLOWED_HOSTS`, the optional bucket variables below, and tuning variables such as `PIER_RUN_LEASE_SECONDS` (the server command's usage text, printed by `node packages/server/src/main.ts help`, lists them all). It uses no platform machine API, private-network feature, or storage client of any one host. A request id is taken from `x-request-id` when a proxy sets one, only to correlate logs.
2. **One standard OCI image runs anywhere**: the root `Dockerfile` (the built `packages/web` page plus the `packages/server` sources and `git`, which serves the agents' memory repositories) runs unchanged on any container host: a single VPS with Docker Compose, a PaaS such as Fly.io, Railway or Render, or Kubernetes. Its entry point is the server command: `serve` (the default), `migrate`, `bootstrap`, `password <handle>`, and the administration commands `agent`, `runner` and `channel`. The daemon is not in the image: it runs on each machine whose agents it starts, with that machine's logins.
3. **Standard interfaces for storage and proxies**:
   - **Storage**: the server keeps what it stores on disk under `PIER_DATA_DIR` (`/data` in the image, declared as a volume): each agent's memory as a git repository, and attachments. Mount a persistent volume there (a named volume with Docker, a persistent volume on a PaaS). Attachments can instead go to any S3-compatible bucket (AWS S3, Cloudflare R2, Tigris, MinIO and others): set `BUCKET_NAME` together with `AWS_ENDPOINT_URL_S3`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and optionally `AWS_REGION` (default `auto`). The server refuses to start when `BUCKET_NAME` is set without the others. Existing files are copied to the bucket with `node packages/server/src/attachments/copyToBucket.ts`. Memory repositories always stay on disk.
   - **Reverse proxies**: behind a proxy that terminates TLS, list the public host name in `PIER_ALLOWED_HOSTS` (sign-in is refused under any host not listed besides `localhost` and `127.0.0.1`). The server reads only the standard `X-Forwarded-Proto` header, to mark the sign-in cookie `Secure`; it reads no host-specific client-IP header.

### 4.2 Deployment topology: one container and one PostgreSQL
Pier needs no Redis, stream processor, or separate gateway. A deployment is **one server container (512 MB–1 GB of RAM) + one PostgreSQL + one persistent volume at `/data`**, plus one daemon on each machine that runs agents. `compose.yaml` is the reference:

- `postgres` (`postgres:17-alpine`, data in a named volume, no published port);
- `migrate`, which runs the image's `migrate` command and exits; the server starts after it succeeds. On a PaaS, run `migrate` as the release step before the new version starts;
- `pier`, the server, published on `127.0.0.1:3000` by default, with the `/data` volume and `stop_grace_period: 30s`.

```sh
docker compose up -d --build --wait
docker compose run --rm pier bootstrap --owner <your-handle> --agent <agent-handle>   # once; prints the tokens
docker compose run --rm pier password <your-handle>                                  # to sign in to the web page
```

Constraints for any host:
- **Run exactly one server instance and keep it running.** The server holds the daemons' WebSocket connections and routes to them from in-process state, so it cannot be scaled out or stopped when idle: turn off any automatic stop or scale-to-zero, and do not run a second instance for high availability.
- Give the server a grace period of at least 30 s on stop (see §4.3).
- Health-check `/healthz` (the image's `HEALTHCHECK` does so every 15 s, after a 20 s start period) and route traffic by `/readyz`.

### 4.3 Four operational contracts for any container host
1. **Listening and two probes**: the server listens on `${HOST}:${PORT}` (`0.0.0.0:3000` in the image). `/healthz` answers when the process is alive; `/readyz` answers `503` while the server is draining or PostgreSQL is unreachable.
2. **Graceful shutdown on `SIGTERM`** (and `SIGINT`): the server marks itself draining at once (`/readyz` returns `503`), stops taking new WebSocket upgrades, closes the daemon and browser connections (close code 1001), lets in-flight HTTP requests finish, and exits. If that takes longer than 25 s it exits anyway, so a host grace period of 30 s is enough. Runs are left as they are: their daemons reconnect to the next server and report them (§2.4). A daemon that shuts down tells the server with `runner:draining`.
3. **15 s WebSocket heartbeat**: both sides ping every 15 s, well under the roughly 60 s idle timeout of common proxies and load balancers (Nginx, Cloudflare, PaaS edge proxies).
4. **Public or private access without code changes**: on a public host, let the platform or a reverse proxy (such as Caddy) terminate HTTPS and set `PIER_ALLOWED_HOSTS`. For access with no public exposure, keep the server on a private address (by default it listens on `127.0.0.1`, and `compose.yaml` publishes it only there) and reach it through Tailscale, WireGuard, or a similar private network. Pier's code does not change either way.
