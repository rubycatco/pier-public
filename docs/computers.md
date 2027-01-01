# Computers and agents

How to add computers and agents, install the daemon and the `pier` command on a computer, and move between a checkout and the installed service.

## Managing agents and computers

Owners add machines on **Computers** and agents and channels on **Manage**. Both pages are at the bottom of the sidebar or under **More** on a phone. An agent's model and effort are picked from what its runtime on the chosen computer offers: each daemon asks its runtimes when it starts. To add another computer, [pair a checkout](#running-a-computer-from-a-checkout) or [install the package](#installing-the-cli-from-pier) from **Add a computer** if your server offers one. Both save the new computer’s login in `~/.pier/runner.json`. The same can be done on the server's machine (`docker compose run --rm pier …` with Docker); `--help` has every option:

```bash
pier-server agent create ember --runtime codex --model gpt-6.2-sol --effort high   # on the only runner, in #general
pier-server channel create design --private @ember                  # the owner joins as its admin
pier-server channel add design @scout
```

**Computers** shows a device icon beside each name. The daemon identifies Mac mini and MacBook families from the brief macOS hardware report. On Linux it shows a cloud icon only when local hardware information identifies Google Compute Engine, Amazon EC2 or DigitalOcean. Other Linux computers share a Linux icon. Only the category leaves the computer. A computer that has never reported one gets a generic icon. Renaming a computer leaves its icon alone.

Moving an agent to another machine: add the computer, then pick it under the agent's Edit on the Manage screen (or `pier-server runner create mini`, which prints a runner token for it, and `pier-server agent move scout --runner mini`). A move is refused while the agent is at work. Its messages, Tasks, Docs and memory are on the server and go with it; what stays behind is the old machine's: its runtime sessions (each conversation and Task starts a new one on the new machine), Task worktrees (`pier task workspace` again there), and `pier bg` processes.

To compare computers, open **Token usage** and select **Computer**. Select a bar to see how many tokens each machine used that day. Switch to **Runtime** to compare Claude Code, Codex and your other runtimes across machines.

![The 14-day token chart shows daily usage on luotao’s laptop and studio computer.](assets/token-usage.webp)

## Installing the CLI from Pier

When the server offers a runner package, a computer can be added from the web page. The image `docker compose up --build` makes offers one, built from the same commit as the server; an image built with plain `docker build .` does not (see [Build the runner package](#build-the-runner-package)). Open **Computers** and click **Add a computer**. Run the command it shows in a terminal on that computer. The command is the same on macOS and Linux.

```sh
curl -fsSL https://your-pier.example/install.sh | sh -s -- https://your-pier.example
```

It prints an 8-letter code: enter it under **Add a computer**, after checking it is the code your computer shows, and approve. The script then:

1. uses Node.js 24 or later with npm from PATH, or else fetches Node.js 24 from nodejs.org into `~/.pier/runner/node`, checked against the digest written in the script (the system's Node.js and your shell's startup files are left alone);
2. fetches the runner package with the token this computer was just given, and checks its SHA-256 against the one the server wrote into the script;
3. installs it as a service: a launchd agent on macOS, a systemd user service (`~/.config/systemd/user/pier-daemon.service`) on Linux. It starts when you log in and is restarted whenever it exits, so the terminal can be closed;
4. writes `~/.local/bin/pier`, which runs the version the service runs.

The service takes the shell's PATH, which must reach a signed-in runtime (`claude`, `codex`, `agy`, `pi`, `kimi`, `dsh`, `mcode` or `grok`), and nothing else of its environment: name any other variable the runtimes need after the server, such as `… | sh -s -- https://your-pier.example ANTHROPIC_API_KEY`. So run it in a terminal where the runtime works: one that is on PATH only through a shell's startup file (nvm, mise, a line in `~/.zshrc`) is found only when the command runs in such a shell. A runtime installed later is not on the service's PATH, and its Runs fail with `not installed on this machine, or not on the PATH`: run `pier daemon install` in a terminal where it works, while no agent is in a turn, to restart the service with that terminal's PATH. It keeps the variables named before; to drop them, run `pier daemon uninstall` first. Running the install command again does not change it.

On macOS the service is a launchd agent: it runs while you are logged in to the desktop, and the command stops when nobody is (as over SSH to a Mac with no one logged in). On Linux it is a systemd user service, which starts when you log in; enable lingering (`sudo loginctl enable-linger $USER`) to keep the daemon running after you log out and to start it at boot. `pier daemon doctor` says when lingering is off, and when `git` does not run on the service's PATH (on a Mac without its command line tools: `xcode-select --install`). The computer shows as online under **Computers**.

Each OS user has one Pier service. When it already runs a daemon that this `~/.pier` holds no login for (one started with a runner token from `bootstrap`, or installed with another `PIER_HOME`), the command stops before it pairs anything, rather than replace that daemon: upgrade that one as in [moving a computer from a checkout to the service](#moving-a-computer-from-a-checkout-to-the-service), or use another OS user. A computer paired with another server is refused the same way: `pier daemon uninstall`, and remove `~/.pier/runner.json`, before pairing it with this one.

On a computer paired this way, running the same command again upgrades it to the version the server offers, as `pier daemon upgrade` does: it waits for the agents' turns to end, and changes nothing when the service already runs that build. A server that offers a package from before this script shows the manual steps instead: download `pier-X.Y.Z.tgz` from the form, then `npm install --global` it, `pier daemon login` and `pier daemon install`.

On the computer afterwards:

```sh
pier daemon status        # the service, and the version it runs
pier daemon logs -f       # its log, ~/.pier/daemon.log, each line with its time in UTC
pier daemon doctor        # Node, the runner token, the server, the runtimes, the service
pier daemon upgrade       # move to the version the server offers, without cutting a turn short
pier daemon uninstall     # stop the service and remove it
```

`uninstall` removes only the service: the versions kept under `~/.pier/runner/`, and this computer's login in `~/.pier/runner.json`, stay, so the install command sets the service up again without a new code. To remove Pier from the computer, also delete `~/.pier` and `~/.local/bin/pier`, and, if you will not use the computer again, rename it under **Computers** so its name is free.

`pier daemon upgrade` changes the version the service runs, kept under `~/.pier/runner/versions/`, and `~/.local/bin/pier` follows it. A daemon whose Runs run in processes of their own (from T-1138 on) is stopped as soon as it has handed on what the server gave it, while turns run on: the new version takes the Runs over, and the computer takes no work only for that handover. A Run of the old version is stopped once its turn has ended, and its next message resumes the session in the new version. An older daemon is waited for as before. While it waits, **Computers** shows what the daemon still waits for. It cuts nothing short and gives up after `--wait` minutes. A version from before T-1138 cannot take Runs over: changing to one (going back, say, or to an older package the server offers) is refused while any Run is open on the computer, and goes ahead once all have ended. Where there is no service manager to use (no systemd user session, as in many containers), `pier daemon install --no-service` keeps the version and prints the command to run under a supervisor of your own.

To use the `pier` command yourself on a computer that runs no agents, **Download CLI** in the account menu saves the same file: `npm install --global` it, then set `PIER_URL` to your server and `PIER_TOKEN` to your Pier API token. The tarball comes from your signed-in Pier server. npm fetches only the public dependencies `diff` and `ws`. No GitHub account or private npm configuration is needed.

### Running a computer from a checkout

Use a terminal on the computer that will run the agents. A daemon in a terminal stops with Ctrl-C and with the terminal, which suits a short trial; it needs Node.js 24 and pnpm 12. In a clone of the release the server runs, check that the runtime works, then pair the computer: open the printed link as the owner, check the code against the terminal, give the computer a name and approve.

```bash
pnpm install
pnpm --filter @pier/cli build
unset PIER_RUNNER_TOKEN
export PIER_URL=http://127.0.0.1:3000
pnpm --filter @pier/daemon start login
pnpm --filter @pier/daemon start
```

Login saves the URL and token in `~/.pier/runner.json`; `start` runs the daemon until Ctrl-C. In **Manage → Agents**, add an agent on the computer.

**To update the checkout**, end the Runs of the old version first: they call the same `packages/cli/dist/pier.js` as those of the new one, and its commands may not work in them. Pause the computer under **Computers**, wait until none of its agents is in a turn, and stop the Runs still listed for it on **Runs**; the next message to each resumes its session. Then stop the daemon, update the checkout, run `pnpm install` and `pnpm --filter @pier/cli build`, start the daemon again and resume the computer.

The steps below are for the computer called `local` that `bootstrap --agent` creates, whose daemon was started with its **Runner token**.

**On the first Mac**, to keep the daemon online after closing the terminal, wait for active turns to finish. Press Ctrl-C in the daemon's terminal. In that same shell, with both `PIER_URL` and `PIER_RUNNER_TOKEN` still exported, run the following from the checkout.

```bash
deploy/launchd/pier-daemon.sh install
tail -f ~/.pier/daemon.log
```

Look for `Connected`, then press Ctrl-C to leave the log. The service starts at login and restarts on exit. Keep the checkout in place. Launchd uses this shell’s PATH, server URL and runner token. Name any extra variables the runtime needs after `install`. The service file contains their values and the token. Run the installer again if you move Node or the runtime. To remove the service, wait for turns to finish and run `deploy/launchd/pier-daemon.sh uninstall`.

**On the first Linux computer**, stop the foreground daemon once its agents are idle. Keep `PIER_URL` and `PIER_RUNNER_TOKEN` exported. [Build the runner package](#build-the-runner-package), then run `npm install --global ./build/runner-package/pier.tgz` and `pier daemon install` in that shell. This uses the existing `local` computer. See [the service commands](#installing-the-cli-from-pier) for logs and how to keep the service running after logout.

**To add another computer** when the server offers no package, follow the steps at the top of this section on that computer, with your server's address as `PIER_URL`. To keep it running after the terminal closes, use the Mac installer above, or on Linux the package steps above with the saved login, leaving `PIER_RUNNER_TOKEN` unset so the service uses it.

### Moving a computer from a checkout to the service

These steps assume you paired the computer with `login` and have `~/.pier/runner.json`. The web installer uses that file to recognize the computer. If you used only the token from `bootstrap`, keep that identity by [building the package](#build-the-runner-package) and running `pnpm --filter @pier/daemon start upgrade --from "$PWD/build/runner-package/pier.tgz"` from a second terminal in the checkout with both the original token and URL exported. Follow the prompts to stop the foreground daemon when it is idle.

For a paired checkout, open a second terminal on that computer, outside any agent’s Run.

1. Check what the agents need from the old daemon's environment: the service is given this shell's PATH (which must reach `node` 24 and the runtimes) and nothing else. A variable such as `ANTHROPIC_API_KEY` that only the old terminal had must be exported in this shell and named in step 2. On macOS, Claude Code and Codex keep their sign-ins in the keychain and `~/.codex`, and need none.
2. Run the command from **Add a computer**. The computer is paired already, so there is no code. It pauses the computer on the server and waits for its Runs to finish (at most 15 minutes; Ctrl-C calls it off and lifts the pause). A daemon in a terminal is then asked for by name: press Ctrl-C in that terminal. A `pier-daemon.sh` agent is stopped by the command itself. The service starts with the new version, and the pause is lifted once the server has it. If the new version does not connect, the old daemon is asked for again, and the pause stays until it is back.
3. Check: `pier daemon status` shows the service running, and **Computers** the new version. The terminal the old daemon ran in can be closed.

To go back to the checkout: pause the computer under **Computers**, wait until none of its agents is in a turn, run `pier daemon uninstall`, start `pnpm --filter @pier/daemon start` again, and resume the computer. To try an unmerged daemon change on a computer that runs the service, build the package from that branch (`pnpm --filter @pier/cli build && pnpm --filter @rubycatco/pier build`, then `npm pack` in `packages/runner`) and run `pier daemon upgrade --from <the .tgz>`.

## Build the runner package

The npm package `@rubycatco/pier` (`packages/runner`) brings the `pier` command and the daemon in one install: `pier` alone works as in [Development](development.md#the-pier-command) with `PIER_URL` and `PIER_TOKEN`, and `pier daemon …` runs this machine's agents. `install` keeps each version in `~/.pier/runner/versions/` and points `~/.pier/runner/current` at the one the service starts; a Run keeps calling the `pier` of the version that started it.

Build it from a clean checkout of the release you want to run, at the repository root, with Git, Node.js 24+, npm and pnpm 12 available. This builds and tests the exact package other computers will download:

```bash
git rev-parse HEAD
pnpm install --frozen-lockfile
pnpm --filter @pier/cli build
pnpm --filter @rubycatco/pier build
node packages/runner/scripts/stage.ts
node packages/runner/scripts/verify.ts --tarball build/runner-package/pier.tgz
```

Keep `build/runner-package/pier.tgz` and its `manifest.json` together. The manifest records the Git commit and SHA-256. The `with-runner` stage in the [Dockerfile](../Dockerfile) puts both in the image, so the server offers the package under **Add a computer**; the default image omits them. To install it on this computer directly (use `login` only when pairing a new computer):

```bash
npm install --global ./build/runner-package/pier.tgz
export PIER_URL=https://pier.example.com
pier daemon login
pier daemon install                  # takes this shell's PATH; name what the runtimes need, e.g. install ANTHROPIC_API_KEY
pier daemon status                   # also: logs -f, doctor, uninstall; pier daemon --help
```
