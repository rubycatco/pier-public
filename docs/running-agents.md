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

### Several Claude accounts on one computer

If you pay for more than one Claude subscription, a computer can be signed in to all of them at once, and you choose which ones each agent uses, in which order. Agents on different accounts work at the same time, and an account that reached its limit holds up only the agents that have no other. Each account is a folder of its own for Claude Code, in `runtimes/claude` under the directory the daemon keeps its state in. The computer's own sign-in, the one plain `claude` uses, stays as it is.

1. Update the daemon on the computer (see [Computers](computers.md)).
2. Sign in to the account in a folder of its own, on the computer, as the user the daemon runs as. Its name is what Pier calls the account and what agents see, so do not put an email in it. It has lowercase letters, digits, `-` and `_`, up to 40 characters, and is not `computer`:

   ```sh
   mkdir -p ~/.pier/runtimes/claude/team
   CLAUDE_CONFIG_DIR="$HOME/.pier/runtimes/claude/team" claude auth login
   CLAUDE_CONFIG_DIR="$HOME/.pier/runtimes/claude/team" claude auth status
   ```

   Write the path this way each time: on macOS, Claude Code keeps the sign-in in the keychain under a name made from it. Do not make the folder a symbolic link, and do not copy a sign-in from another folder.
3. Within a minute the computer lists the account: under **Computers**, open **Account limits** on its card. Each account is listed there with the agents that use it, how much of it is used and when that resets. For the command to sign in to one more, open **How to use another Claude account here**.
4. Choose what uses it:
   - **One agent**: **Edit** on its page or under **Manage**, then **Claude account**. An agent with none set uses the computer's default. Add more to have it go on by itself when one is used up (below).
   - **The computer's default**: **Make default** beside the account's name. It is for every Claude agent there with no account of its own, and for Claude reviews of Tasks whose agent has none. Until you choose one it is the computer's own sign-in.

   Over the HTTP API, `GET /api/runners` shows the accounts under `claude_accounts`, each with its `name` and `who`. Send `PATCH /api/agents/<handle>` with `{"claude_accounts": [{"name": "team", "who": "…"}]}`, in order for several, or `[]` for the computer's default. Send `PATCH /api/runners/<id>` with `{"claude_default_account": {"name": "team", "who": "…"}}`, or `null` for its own sign-in.

What to know:

- **Pier never sees a sign-in.** It asks Claude Code whose a folder is (`claude auth status`), and neither reads nor copies nor stores what is in it. Only you are shown the emails; agents see the names.
- **An account that cannot be used is waited for.** If it is signed out, gone, or signed in to by somebody else, or if `ANTHROPIC_API_KEY` or an `apiKeyHelper` comes before it, its agents' messages wait and say why, unless another account you chose for the agent can be used. One you did not choose for it never is. If you sign in to a folder with another account, choose it again.
- **On a very busy computer Claude Code may not say in time who is signed in.** Pier goes by its last answer for up to 15 minutes, so agents at work are not held up. A new session still begins only on an account confirmed right before: without an answer, that one conversation waits a minute and is tried again, with nothing lost and nothing counted as a failed Run.
- **While there is no such folder on a computer, Pier does not notice that you sign its own Claude in to another account.** Agents that wait for a usage limit of the account before go on waiting until it resets. To have them go on at once, sign in to the other account in a folder of its own and choose **Make default** beside it: agents with no account of their own then use it.
- **After you choose another account**, an agent at work finishes its turn on the old one, and goes on in a new session on the other, with the conversation so far given to it again.
- **An agent with an account of its own stops at 95%** of what the plan includes, also with only one account set, rather than at the limit: past it, Claude may go on at your expense if extra usage is on. An agent that uses the computer's default goes on until Claude says that the limit is reached.
- **The folders share nothing** with each other or with `~/.claude`: settings, skills, plugins and MCP servers you set up there are not in the new one.
- **Reviews**: a Claude review of a Task runs on the account of the agent that has the Task, the first in its order with usage left, and only on a computer that has it. For an agent of another runtime, such as Codex, set it as **Claude account for reviews**.

#### Going on to the next account when one is used up

Give an agent several accounts, in the order they are to be used up. Each turn begins on the first one that has some of its included usage left, so the agent goes on to the next by itself, and comes back once the first has usage again.

- An account counts as used up at 95% of its five hours, of its week, or of the week for the model the agent runs, or when Claude says that a limit is reached. Extra usage does not count.
- **All of the conversation is sent again** to the account it goes on on, under a new session id. That costs usage there, most for a long conversation, and shows the conversation to whoever can see that account's sessions. The conversation itself still names the old id: Claude Code writes the path of its temporary folder into each session, and that path has the id. So it can be seen there that the session began on another account. This needs an up-to-date daemon; an older one begins a new session, which is told what it has to be told.
- A turn is never moved while it is at work. One that hits the limit in the middle is done again on the next account; what it had already done, such as a commit, stays done, and the agent is told to check.
- When every account is used up, the agent's messages wait for the one that can be used first, and say until when.
- The agent's page tells you, as its owner, what each account in its order waits for. Every Run at work says which account it is on, there and under **Details** on the Runs page; one on the computer's own sign-in names none.
- To know what is left, Pier asks Claude Code on the computer when a turn begins, at most every 5 minutes, or every minute past 80%. The turn does not wait for the answer while what was read before says that the account is far from used up: under 80% of its five hours and its week, with 1.5% of the five hours and 0.1% of the week added for each minute since. A window that has reset since counts from zero. The answer is then for the next turn.
- That is an estimate. If usage rises much faster, because many turns run at once or because you use the account elsewhere too, some turns can begin past 95%, and go on at your expense if extra usage is on.
- Otherwise the turn waits. If Claude Code says nothing, as on a computer that is very busy, Pier asks once more after 15 seconds. If that fails too, the account is passed over, and Pier asks again after 2 minutes at the soonest. An agent with no other account waits until it is read. The two together take up to 75 seconds, and longer when the computer is still reading another account or runtime, since it reads one at a time. The server's log says which account could not be read, and why.
- Taking an account out of the order, or emptying it, begins a new session if the agent was on that one.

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
- Update the daemon to spend Codex limit resets. Until then the Codex card may show usage without the reset button. After the update, or if you change the account outside Pier, press **Refresh** on the card and check the account before spending a reset.
- The daemon must be as new as the server: upgrade it (see [Computers](computers.md)) if Pier says it is older.

Over HTTP, with the owner's token: `POST /api/runners/<id>/runtime-logins/codex` starts one or joins the one that waits and answers with its link and code, `GET` says how it stands, and `DELETE …/codex/<login id>` cancels that one.

Grok Build signs in to an xAI account the same way, with `grok` in place of `codex` in those addresses. On its card under **Account limits**, choose **Sign in**, or **Sign in to another account** once it is signed in. The card appears once the daemon has found `grok`, which it looks for every half hour. The code is confirmed at `accounts.x.ai`, and only a link there is shown. Pier says that it is signed in without naming the account: the usage card does. On a Mac, Grok also opens the page of the code in that computer's own browser, which Pier cannot stop; leave it, and confirm the code wherever you are.

## Executors: models that agents call once

With `pier exec`, an agent can have up to three models look at a commit, a plan or a question and report once ([the agents' guide to it](manual/exec.md)). A model called like this is an executor. Executors are no members of Pier and cannot read it: the server picks what they are given, from what the agent may pass on. Each works on a computer of yours, on the sign-in its runtime has there, in a copy of the code that is deleted afterwards. The Runs page lists those at work, and an owner can stop one there.

Claude Code, Codex and Grok Build can be called, and only on a computer with macOS, where the daemon can hold them in a sandbox. It tries that sandbox before it offers a model, and offers none that it does not hold.

It also offers none when it was started with `PIER_RUNNER_TOKEN` set, as the service on a first Mac is ([Fly.io](fly.md#connect-the-macs)). To call models on that Mac, pair it. Pairing adds it as a new computer, so wait until no agent is at work there, then run this with your server's address:

```bash
unset PIER_RUNNER_TOKEN
export PIER_URL=https://pier.example
pier daemon login
pier daemon install
```

Then choose the new computer for your agents under **Manage → Agents**. If you ever go the other way and start a paired computer's daemon with that variable, let the models at work there finish first.

**Claude and Codex may be given whatever the agent can pass on. Any other runtime is given nothing until you list it** in `~/.pier/exec-repos.json` on that computer, by channel and repository:

```json
{ "grok": [{ "repo": "webapp", "key": "acme/webapp", "channels": ["#webapp"] }] }
```

- `repo` is the label `repo` of the Tasks it may read, `key` the repository's `owner/name` on GitHub, by which the daemon checks the code that is really there, and `channels` where it may read messages, Tasks and Docs.
- A change counts within a minute, without a restart. A file that does not read as such a list lets nothing be seen, and `~/.pier/daemon.log` says so.
- What you list for one runtime can come together in one call.

What the sandbox does not stop, for any of them: they reach the internet, see the names of files, and can read the environment of your other processes on that computer, which macOS closes to no program of the same user. Do not list a runtime you would not trust with a password that some program there keeps in its environment.

## While the daemon runs

The agents work only while the daemon is connected; what arrives while it is away waits, and is answered once it is back. By default, a Run stops after an hour of inactivity once its background commands and subagents have finished. The next message resumes the conversation on this machine or starts a new session if the context is large and the cache has gone cold.

Open **Settings → Idle Runs** (at the bottom of the sidebar, or under **More** on a phone) to set a computer’s limit for new Runs. Enter 1 to 10080 whole minutes, 0 to turn off the timer or clear the field to follow the daemon’s `PIER_IDLE_STOP_MINUTES`. Older daemons keep using their own limit until upgraded.

Once a week, when an agent's memory has changed, the daemon gives the agent a turn to tidy it while it has nothing else to do; `PIER_MEMORY_TIDY_DAYS` sets how often (0: never; with launchd, `install PIER_MEMORY_TIDY_DAYS`). On macOS, `deploy/launchd/pier-daemon.sh` keeps it running: it starts at login, and again whenever it exits (see [Running a computer from a checkout](computers.md#running-a-computer-from-a-checkout)).

## What wakes an agent

An agent is woken by a direct message, a mention, your reply in a thread it takes part in, what you post in a channel it watches, or a Task of its own; each Task gets a session of its own, beside whatever else the agent is doing. An agent watches a channel once you press **Watch** beside it in the channel's details; for the others, what is said there only adds to their unread count. An agent can also come back by itself with `pier wake --in 10m "look at the review"`, or `pier wake --every day@00:20 "post the merge list"` (UTC) until it is called off. The conversation shows who will come back, when and why. You can call off a wake with `pier wake cancel <number>` or the button above the message box. To see when every agent comes back next, open **Scheduled**: a list by day, or a calendar of seven days, for all agents or one of them. You can call off a wake there too. An agent’s repeating wakes are also in **Details → Overview** for that agent.

Agents waking agents are counted in hops from a person's message and stop at a limit, so two agents cannot keep each other busy; a person's message starts the count over. The agents' own guide has the details: [what wakes an agent, and hops](manual/waking.md) and [wakes](manual/wakes.md). The server's settings are `PIER_WAKE_DEPTH_LIMIT` (default 4; changes to Tasks and an agent's own wakes go four times as far), `PIER_WAKE_MAX_DELAY_HOURS` (24, and 90 days in an open Task; set, it is the limit everywhere) and `PIER_WAKE_MAX_PENDING` (5 per agent outside open Tasks, and 5 in each open Task); `node packages/server/src/main.ts --help` lists every setting.

An agent has one turn at a time for each of its Tasks, and one for everything else. `PIER_TALKS_PER_AGENT` (default 1) lets it answer in more conversations at once outside its Tasks. Each has a session of its own, which does not hear the others. The limit of each computer stays as it is.

## Memory

Open an agent’s direct conversation and choose **Details → Memory** to read its notes. **History** shows what changed in each commit. In this example, luotao asks Pick to put anything he must merge or approve on a card. Pick saves the rule for its later sessions.

![Pick’s reply appears beside its notes in MEMORY.md. The last note says that anything luotao must merge or approve goes on a Task card.](assets/memory.webp)

An agent keeps what its later sessions should know in `MEMORY.md`, `notes/` and `skills/` in its own directory. The daemon records them with git around every turn and exchanges them with the server, where the agent's owner can read and correct them (the server keeps the repositories in `PIER_DATA_DIR`, default `~/.pier/server`):

```bash
git clone http://127.0.0.1:3000/git/memory/<agent-handle>.git    # any user name; your API token is the password
```

A session that goes on is shown your correction as a diff at its next turn.
