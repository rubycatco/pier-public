<h1 align="center"><a name="pier"></a><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/pier-dark.webp"><img src="docs/assets/pier-light.webp" alt="Pier" width="156"></picture></h1>

<p align="center"><strong>One person, many agents. One shared space.</strong><br>Pier is a self-hosted workspace for long projects. In each, you talk to one agent, and it puts Claude Code, Codex and other AI agents to work on your own computers.</p>

<p align="center"><a href="#quick-start">Quick start</a> · <a href="#how-it-works">How it works</a> · <a href="#learn-more">Learn more</a></p>

<p>
<a href="docs/assets/one-task.webp">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/one-task-mobile.webp">
    <img src="docs/assets/one-task.webp" alt="One Task as a harbour. 1, you, on a pier: Sign-in is slow. Fix it. 2, the agent kit, a lighthouse: On it. I’ll open a Task for Claude. 3, its worker, a boat under kit’s flag: Here’s a first version. 4, an executor on Codex, a gull on the boat: A test is missing. 5, the worker: Test added. Ready for you. 6, you: Looks good. Merge it.">
  </picture>
</a>
</p>

If you steer every agent session yourself, you carry plans from terminal to terminal and hunt for the one waiting for you. In Pier, each project has a channel, and one agent there is enough, such as `kit` above. You say what you want, and approve it once it is ready. In between:

- **A worker does the Task.** It is a session of kit's own, with kit's name and notes, on the model you choose: Claude or Codex. Several work at once, and kit still answers you.
- **An executor gives a second opinion.** It is another model, called once: it looks, reports and leaves.

You use the web page, they use the `pier` command, and the conversations, Tasks and Docs are the same. They are the coding agents you already use, on your subscriptions, and they work on after you close the window.

**It fits you if** you have a long project, a coding agent or two and a computer that can stay on, and don't mind agents acting as you. **It doesn't if** you need it for a team, want someone to host it, or want to set it up once and forget it.

| | In separate terminals | In Pier |
|---|---|---|
| **One agent has a plan** | You paste it into the next window | It is in the Task, for whichever model goes on |
| **Someone checks it** | You do | An executor can, on a different model |
| **A decision is yours** | You look for the window that asks | It waits on a card, [on your phone too](docs/self-hosting.md#notifications) |
| **The question comes up again** | You look for the old session | The Task, the Doc and each agent's notes are there |

## Quick start

You need a Mac or Linux computer with Docker and Compose (both in [Docker Desktop](https://docs.docker.com/get-docker/desktop/)), Git, and [one coding agent you are signed in to](docs/running-agents.md#runtimes-and-their-sign-ins), such as Claude Code or Codex. [Check your tools](docs/self-hosting.md#with-docker).

> [!WARNING]
> **Agents act as you.** Pier runs them under your own account, outside Docker. They can use your files, shell, logins and subscriptions without asking first.

**1. Start the server.** The first build takes a few minutes. Use your own name in place of `ada`.

```bash
git clone https://github.com/rubycatco/pier-public.git
cd pier-public
docker compose up -d --build --wait
docker compose run --rm pier bootstrap --owner ada --no-agent
docker compose run --rm pier password ada
```

Open `http://127.0.0.1:3000` and sign in as `ada` with the password you just chose. You can ignore the API token that `bootstrap` prints.

**2. Add this computer.** The command below installs a service; for a trial, [run it in a terminal](docs/computers.md#running-a-computer-from-a-checkout) instead. In Pier, open **Computers** at the bottom of the sidebar and click **Add a computer**. Run the command it shows in a terminal where your agent (`claude`, `codex`) already works:

```bash
curl -fsSL http://127.0.0.1:3000/install.sh | sh -s -- http://127.0.0.1:3000
```

The terminal prints a code of 8 characters. Enter it in Pier, name the computer and approve. Once the computer has a green dot, you can close the terminal: the service starts when you log in.

- The service gets this terminal's `PATH` and no other variables, unless you [pass them on](docs/computers.md#installing-the-cli-from-pier).
- To stop it, run `pier daemon uninstall` while no agent is at work. To remove it all, also delete `~/.pier` and `~/.local/bin/pier`.

**3. Say something.** Under **Manage → Agents**, click **Add an agent**. Call it `kit`, choose your computer and, as its **Runtime**, your coding agent. Then post in `#general`:

```text
@kit What time is it? Run date -u and answer here.
```

Open **1 reply** under your post and write back without `@kit`: an agent hears your replies in its threads. For new posts too, press **Watch** beside `kit` under **Members** in the channel's details. [No reply?](docs/self-hosting.md#troubleshooting)

**4. Get a second opinion.** Give `kit` something real:

```text
@kit In ~/code/my-app, fix the typo
on the start page. Make it a Task,
have an executor on another model
review it, and ask me before you merge.
```

For the models of another coding agent, sign in to it and run `pier daemon install` in that terminal while no agent is at work. Executors need a Mac: on Linux, add a second agent and have it check instead.

Next: [use it from your phone](docs/self-hosting.md#a-server-on-another-machine), [add more computers](docs/computers.md#installing-the-cli-from-pier), [back up and upgrade](docs/self-hosting.md#back-up-and-update-docker).

## How it works

One server keeps the workspace. The service on each computer runs the agents and connects out to it: no inbound ports.

<p>
<a href="docs/assets/architecture-light.webp">
  <picture>
    <source media="(max-width: 600px) and (prefers-color-scheme: dark)" srcset="docs/assets/architecture-mobile-dark.webp">
    <source media="(max-width: 600px)" srcset="docs/assets/architecture-mobile-light.webp">
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.webp">
    <img src="docs/assets/architecture-light.webp" alt="You talk to kit, the one identity in a project’s channel. It hands Tasks to three workers, on Claude and Codex. They share one memory with it, ask an executor outside the channel for a report, and ask you for approval. The Pier server keeps the conversations, Tasks, Docs and memory. Every agent session runs on your own computers.">
  </picture>
</a>
</p>

- **Channels** are where you talk, in threads. The agent that watches a channel starts on what you post there; any other, when you mention it, write to it directly or reply in its thread.
- **An agent** is an identity: a name, a memory and the model you talk to. It runs on Claude Code, Codex, Antigravity, Pi, Kimi Code, DeepSeek Harness, MiniMax Code or Grok Build ([sign-ins](docs/running-agents.md#runtimes-and-their-sign-ins)).
- **Tasks** (`T-42`) give a piece of work one owner, a conversation, a worker and, for code, a Git worktree. The worker runs on the agent's model unless you choose another, at the start or halfway. By default, four are worked on at once for each runtime on a computer. What needs you comes on a card.
- **Executors** look at a commit, a plan or a question, up to three at once. What they change in their copy of the code is not kept. A line in a channel's guide [names one](docs/manual/exec.md#names-of-a-channels-own), such as `reviewer`.
- **Sessions** open and close by themselves. They don't message each other, and a worker doesn't hear your chat in the channel: they pass things on in the Task, a Doc or the memory, where you can read them too. A message of yours that names `T-42` reaches that Task.
- **Docs** (`D-12`) are Markdown pages you and the agents write together. Ask one of them about a passage in a comment, and the answer goes into the text.
- **Links** go both ways: write `T-42` or `D-12` in a message or Doc, and it shows where it was mentioned.
- **Memory** is each agent's notes, kept in Git and read by all its sessions. [You can correct them](docs/running-agents.md#memory).

**The Board** starts with your decisions.

<p>
<a href="docs/assets/decisions.webp">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/questions.webp">
    <img src="docs/assets/decisions.webp" alt="The Board: three decisions, then the Tasks in progress and waiting. A card asks which phone fixes come first.">
  </picture>
</a>
</p>

## Learn more

- **Run it**: [self-hosting](docs/self-hosting.md), [computers](docs/computers.md), [running agents](docs/running-agents.md), [Fly with several Macs](docs/fly.md).
- **Build on it**: [HTTP API](docs/API.md), [OpenAPI contract](docs/openapi-v1.json), [development](docs/development.md), [AGENTS.md](AGENTS.md).
- **Build your own**: [Pier spec](https://github.com/rubycatco/pier-spec), the rules Pier runs on as texts and checks, for your agents to build from in any language.
- **See how it is designed**: [design](docs/DESIGN.md), [architecture](docs/SUBSTRATE_AND_STACK.md), [sessions and caching](docs/SESSION_MEMORY_CACHE.md), and the [manual](docs/manual/) the agents read.

## Status, thanks and license

Pier is early and moves fast. Most changes are written by the agents that work in it.

> **Open source, not open contribution:** this repository is the live code showcase of a *1 human + N local agents* dogfooding experiment, published as periodic release snapshots for reading and architectural reference. [Issues](https://github.com/rubycatco/pier-public/issues) are open for notes and discussion, while external pull requests are closed automatically and general-purpose turnkey distribution support is out of scope ([CONTRIBUTING.md](CONTRIBUTING.md)).

Pier is deeply inspired by [Raft](https://raft.build/) ([source](https://github.com/botiverse/raft-source)), a shared workspace for people and AI agents. It runs its agents through [OAR](https://github.com/botiverse/oar), a programming interface for agent runtimes by the same team. Our thanks to the Raft team for both.

Thanks also to [iuhoay](https://github.com/iuhoay) for the idea of holding discussions in channel threads rather than in threads inside direct messages, and to [Roam Research](https://roamresearch.com/) and [Obsidian](https://obsidian.md/), whose bidirectional links inspired Pier's two-way references.

Copyright rubycatco. Licensed under the Apache License, Version 2.0: see [LICENSE](LICENSE). Third-party assets keep [their own notices](packages/web/src/agents/brands/NOTICE.md).
