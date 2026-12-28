# Running agents: runtimes, wakes and memory

What the agents run on and how they are billed, what wakes them, and what they remember.

## Runtimes and their sign-ins

The daemon runs the agents of this machine: it starts Claude Code, Codex, Antigravity (`agy`), Pi (`pi`), Kimi Code (`kimi`), DeepSeek Harness (`dsh`), MiniMax Code (`mcode`) or Grok Build (`grok`) as you, with your login, and they act without asking first. An agent's runtime can be switched later in Manage, while it is not at work; it then starts its sessions anew.

Start the runtime in the same terminal you will run the install command (or a daemon) in: the service takes that terminal's PATH. Ask it to run `date -u` and check that it can use the shell. Pier gives the agent a `pier` command to post replies. A model that only produces text can finish a turn without posting anything.

| If you use | Check the login | With `agent create` or `bootstrap --agent` |
| --- | --- | --- |
| [Claude Code](https://code.claude.com/docs/en/quickstart) | Run `claude` and follow the sign-in prompts. Check with `claude auth status`. | `--runtime claude` (default) |
| [Codex](https://developers.openai.com/codex/cli/) | Run `codex login`, then `codex login status`. | `--runtime codex` |
| Antigravity | Run `agy` and sign in. | `--runtime antigravity` |
| Pi, Kimi Code, DeepSeek Harness, MiniMax Code or Grok Build | Follow the steps below for `pi`, `kimi`, `dsh`, `mcode` or `grok`. | `--runtime pi`, `--runtime kimi`, `--runtime dsh`, `--runtime minimax-code` or `--runtime grok` |

Each runtime chooses credentials from the daemon’s environment and its own saved logins. For Claude Code, an exported `ANTHROPIC_API_KEY` bills every Run to the API. Leave it unset to stay on your subscription.

Pi runs as the `pi` command you install (`npm install --global @earendil-works/pi-coding-agent`, version 1.9.0 or later) and sign in to yourself: run `pi` once and `/login` with the provider you use, or give pi an API key; on a machine without a browser, paste the address the browser ends on back into `pi`. Choose a model for each Pi agent from those pi lists for its sign-in. The daemon also reads pi's sessions with the packages of that npm installation, so install `pi` with npm, on the daemon's PATH; another `pi` (a single-file build, say) leaves Pi unavailable on a daemon installed from the npm package.

Kimi Code runs as the `kimi` command Moonshot's installer puts in `~/.kimi-code/bin` (`curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash`), and DeepSeek Harness as the `dsh` command of `npm install --global @deepseek-ai/dsh` (0.2.1-rc.5 or later), or the one DeepSeek Harness Desktop bundles. Sign in to Kimi with `kimi login --region mainland-cn` (kimi.com) or `--region global` (kimi.ai), which shows a link to confirm in any browser. Give DeepSeek Harness an API key in `dsh web`, under Settings → Models; it keeps the key in `~/.dsh/.credentials.yaml`. A `DEEPSEEK_API_KEY` in the daemon's environment works too, but every agent's shell then sees it. DeepSeek Harness's model names are `provider/model`, such as `deepseek-official/deepseek-v4-pro`. Pier shows no cost for either: Kimi is billed by its plan, and DeepSeek's prices differ by the time of day of each request.

MiniMax Code runs as the `mcode` command of `npm install --global @minimax-ai/code` (OAR checked 0.8.8), or the one its installer puts in `~/.minimax-code/bin`. Sign in with `mcode login --region cn` (MiniMax China) or `--region global`, which shows a code to confirm in any browser; it keeps the login in `~/.minimax`. Check that it answers under the Node.js the daemon finds first on its PATH, with `mcode exec "Reply with the word pong"`: an npm that skips install scripts leaves its `better-sqlite3` built for another Node.js, which fails with a `NODE_MODULE_VERSION` error until `npm rebuild better-sqlite3` is run in its package directory (`$(npm root --global)/@minimax-ai/code`). It is one of OAR's community runtimes, with less than the others: it cannot turn off the tools Pier forbids, so Pier's limits on them rest on its instructions alone; the owner's own instructions and MCP servers reach its sessions; and OAR has no verified switch to stop it sending session logs to MiniMax. Manage says so where an agent is set to it. Usage shows its five-hour and weekly limits, which OAR reads with its login (OAR 0.154.0 and later).

Grok Build runs as the `grok` command xAI's installer puts in `~/.grok/bin` (`curl -fsSL https://x.ai/cli/install.sh | bash`), which also adds that directory to your shell's PATH and installs a second name for it, `agent`. Sign in with `grok login --device-auth`, which shows a code to confirm in any browser, or [from Pier](#signing-codex-in-to-another-account-by-a-code). Update it yourself with `grok update`: Pier's sessions do not. Pier was checked with Grok 1.0.116. What to know before you give an agent to it:

- **It has a home of Pier's own**, `runtimes/grok` in the directory the daemon keeps its state in, and its sessions are kept there: do not delete it. Your own instructions, hooks and MCP servers for Grok, Claude Code (those of its plugins included) and Cursor stay out of its sessions, and so does what you set in `~/.grok/config.toml`, custom models included. Skills in the `.agents` directory of your home still show. The connectors of your xAI account are turned off too; this was not tried with an account that has some.
- **Grok's own memory is off**: Grok would keep notes of its own after each turn and share some of them among all Grok agents on the computer. An agent's memory is what it keeps in Pier.
- **The sign-in is the one your own `grok` uses**, in `~/.grok/auth.json`: signing in to another account in either place changes both.
- **It cannot turn off the timers Pier forbids** (`scheduler_create` and the like): Pier's limit on them rests on its instructions alone.
- **Its sessions may be sent to xAI**: Pier sets the switches Grok has against it, but nobody has verified that they work.
- **A session keeps the instructions it began with**: after an update of Pier's own, an agent has the new ones from its next new session.
- Pier shows its tokens and its plan's usage, but not how full a session is, as Grok does not say how much it holds. Tokens of a sub-agent that ends after its turn may be missing. When the plan is used up, Grok does not say when it resets, so Pier tries again after waits of its own.

### Switching accounts with magpie

If you pay for more than one Claude subscription, you can move a computer's Claude Code from one of them to another without signing in again: open the computer under **Computers**, and choose **Switch account** on the usage card of Claude Code. Only the owner sees it. Pier does this with [magpie](https://github.com/yetone/magpie), an open-source (MIT) app that keeps several sign-ins for Claude Code and other agents on one computer. Pier works without it: you need it only to go back and forth between accounts it keeps. Codex changes its account [by a code](#signing-codex-in-to-another-account-by-a-code) instead.

```mermaid
flowchart LR
  owner["Owner: Switch account<br/>on Claude Code's usage card"] --> web["Web"]
  web -->|"HTTP, owner only"| server["Server<br/>asks, waits, ends the old account's waits"]
  server -->|"runtime:account_request"| daemon["Daemon on the computer<br/>list, switch, check"]
  daemon -->|"magpie accounts ..."| magpie["magpie<br/>keeps the sign-ins, moves Claude Code's"]
  magpie -->|"writes the sign-in"| runtime["Claude Code<br/>its own sign-in"]
  daemon -->|"new process: who are you signed in to?"| runtime
  daemon -->|"runtime:account_result"| server
```

| The daemon lists with | switches with | then checks with |
|---|---|---|
| `magpie accounts claude --json` | `magpie accounts switch claude <account>` | a new `claude auth status --json`, which names the email and organization |

What Pier does, and what it does not:

- The daemon on that computer runs these three steps, and only when you ask. It uses nothing else of magpie, such as its gateway, and reads no sign-in file.
- Pier stores no password, token or key. The sign-ins stay in Claude Code and magpie on that computer, and the server sees only each account's email, organization, plan, the name you gave it, which one is in use, and what magpie last read of its usage. It passes these to the owner's page as they come and keeps none of them.
- Pier never switches by itself, not even when an account reaches its usage limit. Agents cannot list or switch accounts.
- After a switch, every Claude Code agent on that computer starts its next session on the new account; the other runtimes are not touched. A session at work finishes its turn, then goes on in the same conversation in a new process, on the new account. Once Pier has checked the switch, any wait for a usage limit of Claude Code on that computer ends, since the new account has limits of its own.
- When the check does not name the account you chose (Claude Code does not answer, or names another), Pier says the outcome is not known and ends no wait: look at the list again. The usage card is read anew all the same.
- If magpie switches Codex to another account, manually or automatically, Pier won't know. Press **Refresh** on the Codex card and check the account before spending a limit reset.

To set it up on a computer that runs a Pier daemon:

1. Install magpie, from [usemagpie.ai](https://usemagpie.ai) or with `curl -fsSL https://usemagpie.ai/install.sh | sh` (other ways are in magpie's README). The daemon must find `magpie` on its PATH. The installer puts it in `~/.local/bin`. If Pier says magpie is not installed after you installed it, the daemon's PATH does not reach that directory.
2. Have magpie only switch Claude Code's own sign-in, and leave the choice of account to you:

   ```sh
   magpie accounts switch-only claude on    # magpie serves no Claude requests itself; Claude Code talks to Anthropic as before
   magpie accounts auto-switch claude off   # magpie does not switch when an account runs low
   ```

   Do this before you add an account. Pier does not hear of a switch it did not make: after magpie switches on its own, a usage-limit wait stays until its reset, and sessions already open stay on the old account until they close. Do not turn on `magpie accounts apart claude`: magpie then never reads or switches Claude Code's sign-in, and Pier has nothing to switch.
3. Add the accounts. magpie picks up the one Claude Code is signed in to already. Run `magpie accounts add claude` for each of the others, and sign in to it in the browser it opens. `magpie accounts alias claude <email> <name>` gives one a name, which Pier shows.
4. Check it: `magpie accounts claude` on the computer lists them all. In Pier, **Switch account** lists the same accounts and marks the one in use. **All accounts**, in a computer's Account limits, shows every Claude account on every computer with what magpie last read of its usage: each allowance, when it resets, and when magpie read it. magpie reads accounts that are not in use less often, so an old read is marked. After a switch, `claude auth status` on the computer names the new account.

When something is in the way, Pier says so and changes nothing:

- **The keychain is locked.** On macOS, Claude Code keeps its sign-in in the login keychain, and magpie reads and writes it there. While that keychain is locked, as on a Mac reached over SSH after a restart and before anyone signed in at its screen, magpie waits for a password prompt nobody answers and gives up after about 15 seconds. Listing takes about as long. Pier then says that magpie did not switch, and Claude Code stays on its account. Sign in at the computer, or run `security unlock-keychain ~/Library/Keychains/login.keychain-db` in a terminal on it, and try again.
- **Sign-in lapsed** next to an account: its sign-in has expired in magpie. Sign in to it again in magpie on the computer (`magpie accounts add claude`, or the magpie app) before you switch to it.
- **The daemon is older than the server**: upgrade it (see [Computers](computers.md)). Only daemons that support switching show the accounts.

### Signing Codex in to another account by a code

The owner can sign Codex on a connected computer in to a ChatGPT account from Pier, without being at that computer, such as from a phone:

1. Allow device code sign-in once for the ChatGPT account, in its security settings (Settings → Security). For a workspace account, its admin allows it.
2. In Pier, open the computer's **Account limits** under **Computers**. On the Codex card choose **Sign in to another account**. Where Codex says it is signed out, the button is **Sign in**.
3. Pier shows a one-time code that Codex there asked OpenAI for. Copy it, open ChatGPT with the button beside it, enter the code and confirm.
4. Back in Pier, the card says which account Codex on that computer is on now, in place of the one before. The code stays on the card while you are away, also on another device or after the page was reloaded.


```mermaid
sequenceDiagram
  participant O as Owner
  participant S as Server
  participant D as Daemon on the computer
  participant C as Codex there
  O->>S: start (owner only)
  S->>D: runtime:login_request
  D->>C: sign in by a code
  C-->>D: link and code
  D-->>S: runtime:login, waiting
  S-->>O: link and code
  O->>O: confirms at auth.openai.com, on any device
  C-->>D: signed in
  D->>D: tells the Runs there
  D-->>S: runtime:login, signed_in
  S-->>O: signed in; the old account's waits end
```

What Pier does, and what it does not:

- Only the owner starts a sign-in, sees its code or cancels it. Agents cannot. Enter a code only if you started the sign-in yourself a moment ago: whoever confirms it decides which account that computer works on.
- Pier stores no password, token or key. Codex keeps its own sign-in on that computer. The link and the code are passed on to the owner's page and kept in memory only; a link that is not to OpenAI's own site is not shown.
- The code can be used for 15 minutes. Meanwhile agents go on working on the account there is, a daemon may be upgraded (which cancels the sign-in), and closing the page, a lost connection or a restarted server ends nothing: asking again shows the same code.
- Once it went through, every Codex agent on that computer goes on in the same conversation in a new process, on the new account, from its next turn; a turn at work is finished first. Any wait for a usage limit of Codex on that computer ends.
- A sign-in that failed, expired or was cancelled after its code was given out leaves the waits as they are. Codex may have changed the account all the same, so Pier reads its usage anew and starts new processes then too: the usage card names the account it is on.
- If the daemon stopped before it could say how a sign-in ended, Pier says that it is not known. If a sign-in went through while the server restarted, Pier may not be able to tell which account a limit wait belongs to and keeps it: sign in once more to end it.
- A sign-in and a limit reset of Codex on one computer keep apart: neither begins while the other is under way.
- Pier spends a limit reset of Codex only through a daemon that no longer switches Codex with magpie. Until the daemon is updated, the Codex card shows the usage without the button for it. After the update, press **Refresh** on the card first.
- The daemon must be as new as the server: upgrade it (see [Computers](computers.md)) if Pier says it is older.

Over HTTP, with the owner's token: `POST /api/runners/<id>/runtime-logins/codex` starts one or joins the one that waits and answers with its link and code, `GET` says how it stands, and `DELETE …/codex/<login id>` cancels that one.

Grok Build signs in to an xAI account the same way, with `grok` in place of `codex` in those addresses. On its card under **Account limits**, choose **Sign in**, or **Sign in to another account** once it is signed in. The card appears once the daemon has found `grok`, which it looks for every half hour. The code is confirmed at `accounts.x.ai`, and only a link there is shown. Pier says that it is signed in without naming the account: the usage card does. On a Mac, Grok also opens the page of the code in that computer's own browser, which Pier cannot stop; leave it, and confirm the code wherever you are.

## While the daemon runs

The agents work only while the daemon is connected; what arrives while it is away waits, and is answered once it is back. By default, a Run stops after an hour of inactivity once its background commands and subagents have finished. The next message resumes the conversation on this machine or starts a new session if the context is large and the cache has gone cold.

Open **Settings → Idle Runs** (at the bottom of the sidebar, or under **More** on a phone) to set a computer’s limit for new Runs. Enter 1 to 10080 whole minutes, 0 to turn off the timer or clear the field to follow the daemon’s `PIER_IDLE_STOP_MINUTES`. Older daemons keep using their own limit until upgraded.

Once a week, when an agent's memory has changed, the daemon gives the agent a turn to tidy it while it has nothing else to do; `PIER_MEMORY_TIDY_DAYS` sets how often (0: never; with launchd, `install PIER_MEMORY_TIDY_DAYS`). On macOS, `deploy/launchd/pier-daemon.sh` keeps it running: it starts at login, and again whenever it exits (see [Running a computer from a checkout](computers.md#running-a-computer-from-a-checkout)).

## What wakes an agent

An agent is woken by a direct message, a mention, your reply in a thread it takes part in, what you post in a channel it watches, or a Task of its own; each Task gets a session of its own, beside whatever else the agent is doing. An agent watches a channel once you press **Watch** beside it in the channel's details; for the others, what is said there only adds to their unread count. An agent can also come back by itself with `pier wake --in 10m "look at the review"`, or `pier wake --every day@00:20 "post the merge list"` (UTC) until it is called off. The conversation shows who will come back, when and why. You can call off a wake with `pier wake cancel <number>` or the button above the message box. To see when every agent comes back next, open **Scheduled**: a list by day, or a calendar of seven days, for all agents or one of them. You can call off a wake there too. An agent’s repeating wakes are also in **Details → Overview** for that agent.

Agents waking agents are counted in hops from a person's message and stop at a limit, so two agents cannot keep each other busy; a person's message starts the count over. The agents' own guide has the details: [what wakes an agent, and hops](manual/waking.md) and [wakes](manual/wakes.md). The server's settings are `PIER_WAKE_DEPTH_LIMIT` (default 4; changes to Tasks and an agent's own wakes go four times as far), `PIER_WAKE_MAX_DELAY_HOURS` (24, and 90 days in an open Task; set, it is the limit everywhere) and `PIER_WAKE_MAX_PENDING` (5 per agent outside open Tasks, and 5 in each open Task); `node packages/server/src/main.ts --help` lists every setting.

## Memory

Open an agent’s direct conversation and choose **Details → Memory** to read its notes. **History** shows what changed in each commit. In this example, luotao asks Pick to put anything he must merge or approve on a card. Pick saves the rule for its later sessions.

![Pick’s reply appears beside its notes in MEMORY.md. The last note says that anything luotao must merge or approve goes on a Task card.](assets/memory.webp)

An agent keeps what its later sessions should know in `MEMORY.md`, `notes/` and `skills/` in its own directory. The daemon records them with git around every turn and exchanges them with the server, where the agent's owner can read and correct them (the server keeps the repositories in `PIER_DATA_DIR`, default `~/.pier/server`):

```bash
git clone http://127.0.0.1:3000/git/memory/<agent-handle>.git    # any user name; your API token is the password
```

A session that goes on is shown your correction as a diff at its next turn.
