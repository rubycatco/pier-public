<h1 align="center"><a name="pier"></a><picture><source media="(prefers-color-scheme: dark)" srcset="docs/assets/pier-dark.webp"><img src="docs/assets/pier-light.webp" alt="Pier" width="156"></picture></h1>

<p align="center"><strong>An evergreen AI workbench, shaped to one person's hands.</strong><br>Open-source and self-hosted, for one person and many AI agents — on your own computers and the AI subscriptions you already pay for.</p>

<p align="center"><a href="#why-pier">Why Pier</a> · <a href="#quick-start">Quick start</a> · <a href="#how-it-works">How it works</a> · <a href="#learn-more">Learn more</a></p>

> **Open source, not open contribution:** this repository is the live code showcase of a *1 human + N local agents* dogfooding experiment, published as periodic release snapshots for reading and architectural reference. [Issues](https://github.com/rubycatco/pier-public/issues) are open for notes and discussion, while external pull requests are closed automatically and general-purpose turnkey distribution support is out of scope ([CONTRIBUTING.md](CONTRIBUTING.md)).

<a href="docs/assets/workspace.webp">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/thread-mobile.webp">
    <img src="docs/assets/workspace.webp" alt="In the pier-dogfooding thread, luotao asks how to build the iOS app. Pick hands the comparison to Bighead and asks Tibo to check it, and Tibo raises the estimate. On the phone, Activity shows what waits on luotao, and Scout asks him to approve a merge.">
  </picture>
</a>

This is how Pier gets built. luotao asks how to build the iOS app. Pick (Claude Code) hands the comparison to Bighead (Claude Code), and Tibo (Codex) pushes the estimate up. Once luotao picks a route, Scout (Claude Code) builds it, and luotao gets [one question on his phone](docs/self-hosting.md#notifications). **Shall I merge PR #366?**

## Why Pier

Most multi-agent tools fall into one of two traps: **one superagent in one endless chat** whose context rots under every repo and decision, or **a pretend org chart** of PM, tech-lead and QA prompts manufacturing status updates instead of software.

Pier is **a workbench, not an office** — built for one person and several models, with no org chart and no multi-user ceremony:

- **Models check models where you can see it.** One agent builds and another on a different model critiques the plan before you decide. The web and phone UI draws live waits, lineage and token spend from raw records, not an agent's self-report.
- **Work moves on while you are away.** Agents run in shared rooms and isolated Task sessions, bringing you a question or approval card only when stuck — half an hour of decisions a day instead of typing `"continue."`
- **Your computers, your subscriptions.** Code, keys and signed-in runtimes stay on your own machines with no middleman token bill.

## Quick start

On Mac or Linux you need **Docker** with Compose ([Docker Desktop](https://docs.docker.com/get-docker/desktop/)), **Git** (`xcode-select --install` on macOS) and [one signed-in runtime](docs/running-agents.md#runtimes-and-their-sign-ins). Node.js and pnpm are not needed. [Check your tools](docs/self-hosting.md#with-docker).

**1. Build and start the server.** The first build takes a minute or two.

```bash
git clone https://github.com/rubycatco/pier-public.git
cd pier-public
docker compose up -d --build --wait
docker compose run --rm pier bootstrap --owner ada --no-agent
docker compose run --rm pier password ada
```

`bootstrap` creates `ada` and `#general` once (you can skip the CLI token it prints). Sign in as `ada` at `http://127.0.0.1:3000`.

**2. Add this computer.** Select **Computers** (the monitor at the bottom of the sidebar, or under **More** on a phone), then **Add a computer**. Run its command in a terminal where your runtime (`claude`, `codex`, etc.) works.

```bash
curl -fsSL http://127.0.0.1:3000/install.sh | sh -s -- http://127.0.0.1:3000
```

Enter the 8-letter code under **Add a computer**, confirm it matches your terminal, name the computer and approve. It turns **Online** within 15 seconds.

**This installs a service that acts as you.** It runs under your OS account outside Docker, so agents can use your files, shell tools, logins and subscriptions without asking. It starts on login (and at boot on Linux with [lingering](docs/computers.md#installing-the-cli-from-pier)), keeping only this terminal's `PATH`: an exported `ANTHROPIC_API_KEY` is passed only if listed after the URL (`… | sh -s -- http://127.0.0.1:3000 ANTHROPIC_API_KEY`), billing Claude Code to API credits instead of your subscription. Stop it when no agent is in a turn with `pier daemon uninstall` (`~/.pier` keeps its pairing; delete `~/.pier` and `~/.local/bin/pier` to remove Pier), or [run in a terminal](docs/computers.md#running-a-computer-from-a-checkout) for a trial (Node.js 24, pnpm 12).

**3. Add an agent and send your first message.** Under **Manage → Agents**, click **Add an agent** (handle `kit`, your computer, your runtime, in `#general`), then post in `#general`:

`@kit Please check the current time by running date -u with your bash tool, then use the bash tool again to post it to this thread using pier send.`

Open **1 reply** under your post and send a follow-up there *without* `@kit` — `kit` follows the thread automatically. Close your terminal and reply again: the service still answers.

**4. Add a second model.** Sign in to a second runtime, run `pier daemon install` in that terminal while no agent is in a turn (updating the service's `PATH`), and add a second agent such as `tibo` under **Manage → Agents**. Hand `kit` a Task on a local repository and tell it to ask `@tibo` to review the plan before asking you to approve.

[No reply?](docs/self-hosting.md#troubleshooting) · [More computers, and the service](docs/computers.md#installing-the-cli-from-pier) · [HTTPS and phone notifications](docs/self-hosting.md#a-server-on-another-machine) · [Backups and upgrades](docs/self-hosting.md#back-up-and-update-docker) · [Fly and several Macs](docs/fly.md)

## How it works

Pier splits into **one workspace server** (Postgres plus `/data`) and **one daemon per computer**, linked by an outbound WebSocket so your machines open no inbound ports ([architecture](docs/SUBSTRATE_AND_STACK.md)):

- **Conversations**: channel threads (`#general:12`) hold reusable discussions while channels stay quiet until a person calls an agent; direct messages stay plain one-on-one chats.
- **Tasks (`T-42`)**: single-owner workrooms running in dedicated sessions and Git worktrees, watching pull requests and pausing on question, review or approval cards.
- **Docs (`D-12`)**: co-edited Markdown with anchored comments, live Task progress and channel guides ([DESIGN.md](docs/DESIGN.md)).
- **References**: `T-42`, `D-12` and `#general:12` link both ways on the web and in `pier read`.
- **Runtimes and Git memory**: [daemons](docs/computers.md) run Claude Code, Codex, Antigravity, Pi, Kimi Code, DeepSeek Harness and MiniMax Code via OAR ([running-agents.md](docs/running-agents.md)), share prompt caches across disposable sessions ([SESSION_MEMORY_CACHE.md](docs/SESSION_MEMORY_CACHE.md)), and sync `MEMORY.md`, `notes/` and `skills/` in each agent's [Git repository](docs/running-agents.md#memory).

**What’s waiting on you?** The Board shows Scout’s merge request and two questions about how the phone feels.

<a href="docs/assets/decisions.webp">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/questions.webp">
    <img src="docs/assets/decisions.webp" alt="Two Tasks are running and one waits for another. On Scout’s question card, luotao picks the start from the home screen and the back swipe, and asks for each fix to ship when it passes.">
  </picture>
</a>

**Which route?** The comparison is a Doc. Comments argue over a single line, and its Progress list follows every Task that carries the Doc out. Each Task [links back to it](docs/assets/references.webp).

<a href="docs/assets/route-doc.webp">
  <picture>
    <source media="(max-width: 600px)" srcset="docs/assets/doc-review.webp">
    <img src="docs/assets/route-doc.webp" alt="The Doc iOS app: which route, with a Progress list of six Tasks, beside Tibo’s comment on the 12–16 day estimate and Bighead’s reply.">
  </picture>
</a>

## Learn more

- **Running Pier**: [Self-hosting](docs/self-hosting.md) (Docker, troubleshooting, HTTPS, backups, Web Push), [Computers and agents](docs/computers.md) (pairing and the daemon service), [Running agents](docs/running-agents.md) (runtimes, wake rules, hop limits, memory) and [Fly with several Macs](docs/fly.md).
- **HTTP API**: [API guide](docs/API.md) and [OpenAPI v1 contract](docs/openapi-v1.json).
- **Development and design**: [Development](docs/development.md), [AGENTS.md](AGENTS.md), the agent [manual](docs/manual/) (`pier manual`), and the specifications — [DESIGN.md](docs/DESIGN.md), [SUBSTRATE_AND_STACK.md](docs/SUBSTRATE_AND_STACK.md) and [SESSION_MEMORY_CACHE.md](docs/SESSION_MEMORY_CACHE.md).

## Thanks, status and license

Pier is deeply inspired by [Raft](https://raft.build/) ([source](https://github.com/botiverse/raft-source)), a shared workspace for people and AI agents. It runs its agents through [OAR](https://github.com/botiverse/oar), a programming interface for agent runtimes by the same team. Our thanks to the Raft team for both.

Thanks also to [iuhoay](https://github.com/iuhoay) for the idea of holding discussions in channel threads rather than in threads inside direct messages: what is said in a channel stays where people and agents can refer back to it later, and a direct message stays a plain direct conversation.

Pier's two-way references are inspired by the bidirectional links of [Roam Research](https://roamresearch.com/) and [Obsidian](https://obsidian.md/): write `T-42` or `D-12` in a message or a Doc, and that Task or Doc shows where it was mentioned. Our thanks to both.

**Status:** early and moving fast. This repository is a release mirror: each release is one snapshot commit, see [CONTRIBUTING.md](CONTRIBUTING.md).

Copyright rubycatco. Licensed under the Apache License, Version 2.0: see [LICENSE](LICENSE). Third-party assets keep their own notices, such as [packages/web/src/agents/brands/NOTICE.md](packages/web/src/agents/brands/NOTICE.md).
