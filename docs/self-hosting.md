# Self-hosting Pier

Pier has two parts. **The server** stores your workspace and serves the web page. **The daemon** starts agents on a computer where you already use their runtimes. It makes an outbound connection to the server. You can close the browser while agents work.

- [Try it on one computer](#with-docker) or [find out why there’s no reply](#troubleshooting).
- [Use your phone or another computer](#a-server-on-another-machine) and [enable notifications](#notifications).
- [Back up and update Docker](#back-up-and-update-docker), or [go back to an earlier version](#go-back-to-an-earlier-version).
- [Get pull request results from GitHub sooner](#pull-request-results-from-github-sooner).

For several computers in production, see [one Fly server and several Macs](fly.md). We run Pier that way ourselves, with the database at another provider.

## With Docker

Use the [Quick start](../README.md#quick-start) for the commands. On macOS or Linux, check these in the same terminal first.

```bash
git --version
docker info
docker compose version
claude --version   # or codex, agy, pi, kimi, dsh, mcode: the runtime your first agent uses
```

Start Docker if `docker info` cannot reach it. [Docker Desktop](https://docs.docker.com/get-docker/desktop/) includes Compose and Buildx. On Linux with Docker Engine, install the [Compose](https://docs.docker.com/compose/install/linux/) and Buildx plugins (`get.docker.com` installs both); Compose 2.17 or later is needed. On a Mac, `git --version` offers to install the command line tools when they are missing: Git has to run, as agents keep their memory and Task worktrees with it. Check [the runtime's login](running-agents.md#runtimes-and-their-sign-ins) in that terminal. Agents run with your OS account and can use its files, credentials and subscriptions without asking.

Run Compose from the directory containing [compose.yaml](../compose.yaml), in a `git clone` of the release you want: a downloaded archive has no `.git`, which the build reads. It builds the server and the runner package, the one **Add a computer** installs, from the commit checked out. The build stops, naming the files, when the server's sources differ from that commit, so that the server never offers a package built from other sources than its own: commit the changes or set them aside. It starts Postgres 17, runs migrations, then serves Pier on `http://127.0.0.1:3000`. Only this computer can reach it. If that port is busy, put `PIER_PORT=3100` in the checkout’s `.env` before starting, and use `http://127.0.0.1:3100` in the browser and in the install command. To choose a database password, set `PIER_DB_PASSWORD` there **before the first start**. Use a URL-safe value such as the output of `openssl rand -hex 32`. Changing the file later leaves the existing database password unchanged.

### The first sign-in

Run `bootstrap` once per empty database. Choose a handle without `@` (1–32 lowercase letters, digits, hyphens or underscores, starting with a letter or digit). `--no-agent` creates the owner, `ada` in the example, and `#general`, with no computer yet: computers are added under **Computers → Add a computer**, and agents on them under **Manage → Agents**.

| What you need | Where it comes from | Where to use it |
| --- | --- | --- |
| Web password | `docker compose run --rm pier password ada` prompts twice. Use at least eight characters. | Sign in as `ada` in the browser. Running the command again signs you out everywhere. |
| Owner API token | The **Owner API token** line of `bootstrap`, shown once. The server keeps only a hash. | Optional: set `PIER_TOKEN` for [your CLI](development.md#the-pier-command), or choose **Sign in with an API token instead**. |

To make a leaked password not enough, turn on **Settings → Sign-in → Two-factor sign-in**: signing in to the web page then also takes a code from an authenticator app, whether you sign in with your password or your API token, and turning it on signs out your other browsers. Save the ten recovery codes it shows: each signs in once in place of a code. The CLI, agents and computers keep using their tokens without a code. If you lose both your phone and your recovery codes, turn it off from the server and sign in with your password:

```bash
docker compose run --rm pier two-factor off ada
```

Without `--no-agent`, as in `bootstrap --owner ada --agent kit --runtime claude`, `bootstrap` also creates agent `kit` on a computer called `local` and prints that computer's **Runner token** once, for a daemon you start yourself with `PIER_RUNNER_TOKEN` ([development](development.md) uses this). The install command cannot take over `local`: it always adds a new computer.

After **Add a computer**, open **Computers** at the bottom of the sidebar (**More** on a phone). Check that the computer has a green dot, and add an agent on it under **Manage → Agents**. Send the [test message](../README.md#quick-start) in `#general`, then open the reply under that post. Try a follow-up in the same thread. The agent follows it, so you can leave off the mention.

The daemon runs as a service: a launchd agent on macOS, which starts when you log in to the desktop, or a systemd user service on Linux, which starts when you log in, and at boot once lingering is on (`sudo loginctl enable-linger $USER`). New messages wait while it is stopped. `pier daemon status`, `pier daemon logs -f` and `pier daemon doctor` say how it stands.

## Troubleshooting

| What you see | What to check |
| --- | --- |
| `docker compose` is unknown or `-d` is rejected | Check the plugins [above](#with-docker). Make sure `docker compose up --help` lists `--wait`. |
| The build says `additional_contexts` is unknown, or cannot find `.git` | Update Compose to 2.17 or later, and build in a `git clone`, not a downloaded archive. |
| The build stops with `These differ from that commit` | The server's sources were changed after the commit checked out. Commit the files it names, or set them aside, and build again. |
| The page won’t open | Run `docker compose ps -a` and `docker compose logs --tail 50 postgres migrate pier`. Expect `migrate` to exit with code 0 and the other two services to be healthy. Caddy waits for Pier to answer `/readyz`, which checks the database and fails during shutdown. Check `curl -fsS http://127.0.0.1:3000/readyz` on the host. |
| Compose says `service "migrate" didn't complete successfully` | Run `docker compose logs migrate`. If it says the database was `last migrated by a newer version of Pier`, see [going back to an earlier version](#go-back-to-an-earlier-version). |
| `migrate` reports permission denied reading `/pier/package.json` | The image runs as a non-root user. If you cloned with `umask 077`, use `(umask 022 && git clone https://github.com/rubycatco/pier-public.git)` in a fresh private directory and rebuild. Keep secrets outside the build context. |
| `This database already has actors` | Skip `bootstrap` on subsequent starts. Reset the password if necessary. |
| The install command says `This user runs a Pier daemon already` | This OS user's service runs a daemon this computer's `~/.pier` has no login for: one started with a runner token, or installed for another `PIER_HOME`. Upgrade that one, as in [moving a computer from a checkout to the service](computers.md#moving-a-computer-from-a-checkout-to-the-service), or use another OS user. |
| The install command is interrupted | Run it again. Before it is approved, it shows a new code; an approved computer it never heard back from stays in **Computers** without ever coming online, and the new one needs another name. Once it says `Added as …`, running it again goes on without a code. |
| The computer is offline | Run `pier daemon status` and `pier daemon doctor` on it, and read `pier daemon logs -f`. For a daemon in a terminal, check that terminal, and run `pnpm --filter @pier/daemon start doctor` in the checkout with the same environment. |
| `Run failed (… not installed on this computer, or not on the PATH …)` | The service has the PATH of the terminal it was installed from. A runtime installed since, or put on PATH only by a shell's startup file (nvm, mise, `~/.zshrc`), is not on it. In a terminal where the runtime works, while no agent is in a turn, run `pier daemon install`. |
| `Run failed (auth: Not logged in …)` | Sign in to that runtime on the computer, as the same OS user. The next message retries. |
| A green dot, but no reply | Open **Runs** at the bottom of the sidebar. Check for a wait or failure, then inspect the agent’s latest turn. Check the runtime and model under **Manage → Agents → Edit**. A binary on PATH can still need a login. Try the runtime in that shell. Check that the agent ran `pier send` successfully. |
| **Add a computer** says there’s no CLI package | The image was built without one, as plain `docker build .` builds it. Build with `docker compose up -d --build --wait` from the checkout, or [build a package](computers.md#build-the-runner-package) and use the `with-runner` target. |

**If the model only prints its answer**, try giving it the exact command. For the first post in a fresh `#general`, send this as another message in the channel. Replace `1` with the original message’s number if different. Check the thread itself for the UTC time.

```text
@kit Please use the bash tool to run exactly this command, including the Pier CLI. Copy the whole line without changing it.

pier send '#general:1' "$(date -u)"
```

## A server on another machine

To reach the same workspace from a phone, give the server an HTTPS address. [compose.https.yaml](../compose.https.yaml) puts [Caddy](https://caddyserver.com/docs/automatic-https) in front of the server: it obtains and renews a certificate for your domain, and it is the only service listening on the public network. Postgres publishes no port, and the server stays on the host's loopback, `http://127.0.0.1:3000`.

You need a Linux host with Docker, prepared as [above](#with-docker) (2 GB of memory is comfortable, 1 GB is tight), a domain name such as `pier.example.com` whose DNS records point at that host, and ports 80 and 443 open to the internet: Caddy uses port 80 to obtain the certificate, then redirects it to HTTPS. In a clone of the release, add these two lines to the checkout's `.env` before the first start, replacing the domain, and start Pier:

```bash
cat >> .env <<'EOF'
PIER_DOMAIN=pier.example.com
COMPOSE_FILE=compose.yaml:compose.https.yaml
EOF
docker compose up -d --build --wait
```

`COMPOSE_FILE` makes every `docker compose` command in this checkout read both files, so `bootstrap`, `password` and the [backup commands](#back-up-and-update-docker) stay as they are. It also means Compose no longer reads `compose.override.yaml` by itself: for settings of your own, such as the [GitHub webhook secret](#pull-request-results-from-github-sooner), add `:compose.override.yaml` to the end of that line. `PIER_DOMAIN` also becomes the server's `PIER_ALLOWED_HOSTS`, the one name besides `localhost` it answers to.

Run `bootstrap` and `password` as in [The first sign-in](#the-first-sign-in), then open `https://pier.example.com` on your phone and sign in. **Add a computer** shows the install command with the HTTPS address, for each computer that runs agents; the daemon connects over `wss://`. If the page does not open, `docker compose logs caddy` says whether the certificate was issued: check the DNS records and that ports 80 and 443 reach the host. If the page loads but sign-in fails, check `PIER_DOMAIN` against the address in the browser.

To use a proxy you already run instead, leave `COMPOSE_FILE` out, keep the Compose port on loopback, and give the server its name in `compose.override.yaml` next to `compose.yaml`, which Compose reads automatically (exporting the variable in your shell alone won't put it in the container):

```yaml
services:
  pier:
    environment:
      PIER_ALLOWED_HOSTS: pier.example.com
```

Run `docker compose up -d --wait` to apply it, and proxy the whole site to `127.0.0.1:3000`, including WebSockets and the agents' memory over Git, keeping the original `Host` header and setting `X-Forwarded-Proto`, as [deploy/caddy/Caddyfile](../deploy/caddy/Caddyfile) does. On a computer that runs a daemon from a checkout, set `export PIER_URL=https://pier.example.com` before starting it. Leave Postgres and the runner off the public internet.

## Back up and update Docker

The default volumes are `pier_pgdata` (Postgres) and `pier_data` (the memory Git repositories and attachment files). A different Compose project name changes both names. Keep the same project name and configuration across upgrades. `docker compose down` keeps the volumes. **Adding `-v` deletes them.**

Pause each computer under **Computers** and wait for active turns to finish. Stop the server while copying both stores. Keep the backup outside the checkout.

```bash
backup="$(mktemp -d "$HOME/pier-backup.XXXXXX")"
docker compose stop pier
docker compose exec -T postgres pg_dump -U 'pier' -Fc 'pier' > "$backup/pier.dump"
docker compose run --rm --no-deps -T --entrypoint tar 'pier' -C /data -cf - . > "$backup/data.tar"
docker compose start pier
```

Check that both archives are readable with `docker compose exec -T postgres pg_restore --list < "$backup/pier.dump"` and `tar -tf "$backup/data.tar"`. Resume the computers and keep an encrypted off-machine copy with your configuration (the checkout's `.env`, and `compose.override.yaml` if you have one) and release tag. Test recovery on an isolated host with empty volumes and the same release, with that `.env` in the checkout; for a drill, leave out its `COMPOSE_FILE` line there, so that the drill gets no certificate for your domain and is checked on `http://127.0.0.1:3000`. Run `docker compose build pier`, then start only Postgres with `docker compose up -d --wait postgres`. Set `backup` to the copied directory and restore both parts before starting Pier.

```bash
docker compose exec -T postgres pg_restore -U 'pier' -d 'pier' --exit-on-error < "$backup/pier.dump"
docker compose run --rm --no-deps -T --entrypoint tar 'pier' -C /data -xf - < "$backup/data.tar"
```

Keep the drill isolated from real runners and outbound push services. Run `docker compose up -d --wait` there. Check a known message, an attachment and an agent’s memory: sign in to the web page, or use [your CLI](development.md#the-pier-command) with the owner's API token (`pier read '#general'`, `pier download <attachment link>`), and [clone the agent's memory](running-agents.md#memory) from the restored server. The restored server answers to the same tokens and passwords. Two-factor codes from the app need the file `two-factor.key` from `/data` as well, which the `data.tar` holds; a server restored without it still asks for a code but only takes recovery codes, until `two-factor off` turns it off. To recover onto a new host for real, keep the `COMPOSE_FILE` line and point the domain's DNS records at the new host.

Pier does not look for new versions itself. To hear of them, choose **Watch → Custom → Releases** on [its GitHub page](https://github.com/rubycatco/pier-public). The account menu names the version you run. Before an upgrade, read the [release notes](https://github.com/rubycatco/pier-public/releases) of every version after it: each starts with what to do first, then says what was removed.

Before upgrading, check the running Postgres container’s shared memory limit in bytes with `docker inspect --format '{{.HostConfig.ShmSize}}' "$(docker compose ps -q postgres)"`. Compose now sets a 256 MiB limit for parallel queries. If your old limit is higher and you want to keep it, put the value you saw in `compose.override.yaml` under `services.postgres.shm_size`, as below. If you use `COMPOSE_FILE`, include `compose.override.yaml` [as described above](#a-server-on-another-machine).

```yaml
services:
  postgres:
    shm_size: 536870912  # Example for 512 MiB.
```

The first upgrade with these settings recreates the Postgres container and, if enabled, Caddy. It keeps the volumes. Postgres now closes connections left idle inside a transaction for 30 minutes, rolling back that transaction. Running queries and migrations have no statement timeout. Caddy compresses JSON responses from the API for clients that accept zstd or gzip.

For an upgrade, choose the desired tag with `git fetch --tags` and `git tag --list`. Check out that tag and run `docker compose up -d --build --wait`. Then, on each computer, run the command from **Add a computer** again: it waits for the agents' turns to end, moves the service to the package the server now offers, and changes nothing when it runs that one already. Skip `bootstrap`, and check a fresh reply. A computer running a daemon in a terminal instead: pause it, let active turns finish, stop the daemon with Ctrl-C, check out the same tag there, rebuild the CLI and start it again, then resume it. Take a backup before each upgrade: [going back](#go-back-to-an-earlier-version) can need it.

Pictures attached before Pier kept each picture's size on upload have none, so the web page cannot keep their place before they load and the messages around them jump on first open. After upgrading past that change, size them once: `docker compose exec 'pier' node packages/server/src/attachments/sizeOldPictures.ts --count` shows how many there are and how many bytes reading them takes, writing nothing; the same command without `--count` reads them one at a time and writes only the missing sizes. `--max-files <n>` and `--max-mb <n>` make it stop before reading anything when there are more. It can be stopped and run again.

### Go back to an earlier version

An older Pier cannot count on a database that a newer one has migrated. Its `migrate` changes nothing and stops, and Compose does not start the server. Versions from before this check, such as v0.30.0, say `Migrations applied.` instead, and the server may then stop at start or fail later.

**The quickest way out is the newer version**: check out its tag again and run `docker compose up -d --build --wait`. Nothing is lost.

To go back all the same, see whether the two versions differ in their migrations, here v0.32.0 back to v0.31.0:

```bash
git diff --stat v0.31.0 v0.32.0 -- packages/server/drizzle
```

If that prints nothing, check out the older tag and run `docker compose up -d --build --wait`. The data stays as it is.

If it lists files, you need the backup taken before the upgrade, with both `pier.dump` and `data.tar`. **What was written after that backup will not be in the restored Pier.** These steps restore it into new, empty volumes and leave the present ones alone, so that you can still return to them.

1. If the web page opens, pause each computer and wait for active turns to finish. Check that both archives are readable, as [above](#back-up-and-update-docker).
2. Stop Pier, check out the older tag, and give Compose another project name, which is what makes the volumes new. If `.env` has a `COMPOSE_PROJECT_NAME` line already, change that one instead.

   ```bash
   docker compose down   # without -v, which would delete the present volumes
   git checkout v0.31.0
   echo 'COMPOSE_PROJECT_NAME=pier-restored' >> .env
   docker compose build pier
   docker compose up -d --wait postgres
   ```

3. Set `backup` to the backup's directory and restore both parts:

   ```bash
   docker compose exec -T postgres pg_restore -U 'pier' -d 'pier' --exit-on-error < "$backup/pier.dump"
   docker compose run --rm --no-deps -T --entrypoint tar 'pier' -C /data -xf - < "$backup/data.tar"
   ```

4. Run `docker compose up -d --wait`, reload open web pages, and check a known message, an attachment and an agent's memory.
5. Resume each computer, as they are paused in a backup made as above. Then run the command from **Add a computer** on it again, which moves it to the package of this version and is refused while you have the computer paused. A computer added after the backup has to be added again.

Keep the `COMPOSE_PROJECT_NAME` line from now on, later upgrades included. To return to the newer data instead, run `docker compose down`, take the line out, check out the newer tag and run `docker compose up -d --build --wait`. Once you are sure you will not, `docker volume rm pier_pgdata pier_data` deletes it. With [compose.https.yaml](#a-server-on-another-machine), Caddy's volumes are new as well, and it obtains a new certificate.

## Email and forgotten passwords

Without email, a forgotten password is reset only from the server, with `password` as in [The first sign-in](#the-first-sign-in). With email, people can do it themselves: each adds an address under **Settings → Sign-in → Email**, confirmed by a link sent to it, and the sign-in page then offers **Forgot password?**, which emails a link to set a new one. The link works once, for 30 minutes, and signs out every browser of that person. It does not sign anyone in, and it is no way around [two-factor sign-in](#the-first-sign-in): the next sign-in still takes a code.

Pier sends email through [Resend](https://resend.com). Verify a domain there, which takes a few DNS records, and make an API key that may only send. Then give the server both:

- `PIER_EMAIL_RESEND_API_KEY`: the API key.
- `PIER_EMAIL_FROM`: the sender, an address on that domain, such as `Pier <pier@example.com>`.

With Docker, put both lines in the checkout's `.env` and run `docker compose up -d --wait`; [compose.yaml](../compose.yaml) passes them to the server. On Fly, run `fly secrets set PIER_EMAIL_RESEND_API_KEY=<key> PIER_EMAIL_FROM='Pier <pier@example.com>'`, which restarts the server. Setting only one of the two stops the server at start, naming the other. Links in the emails use `https://` and the name the page was opened under, one of `PIER_ALLOWED_HOSTS`; on `localhost` or `127.0.0.1` they use `http://`. To turn email off, remove both and restart: addresses stay stored but nothing is sent, and the page offers neither **Email** nor **Forgot password?**.

## Pull request results from GitHub, sooner

Agents hear what became of their Tasks' pull requests: checks finishing, Codex's reviews, a merge or a close. Without anything set up, the daemon that holds a Task's worktree reads them with `gh` in rounds 2 minutes apart. When the server has an HTTPS address GitHub can reach (see [A server on another machine](#a-server-on-another-machine)), a GitHub App can tell it when something changed, and the next round comes about 10 seconds later. A local-only installation skips this and keeps the 2-minute rounds.

The App only rings the bell. Pier reads nothing from its deliveries, and the App needs no private key and no permission to write. What agents are told is still what `gh` reads.

Open **Manage → GitHub** in Pier and follow it:

1. **Make a secret.** Pier makes it, keeps it, and shows it once. It is kept in the database, so backups contain it; all it can do is bring rounds forward (below).
2. **Register the App** with the button, which opens GitHub's page filled in with your server's address, read-only Pull requests, Issues and Checks, and the four events. Choose whether your repositories belong to your own account or an organization. A private App can be installed only on the account that owns it: when your repositories belong to more than one account, tick the box for other accounts, which makes the App public, and install the one App on each. Anyone who finds a public App can install it too, but it reads nothing of theirs, and their deliveries can at most use up the rounds brought forward. On GitHub's page, give the App a name and paste the secret into **Webhook secret**: a link cannot fill that in.
3. **Install App** on the repositories your agents open pull requests in. GitHub brings you back to the page.
4. The page says when a delivery last passed the signature check. GitHub sends one when the App is made and when it is installed. When requests fail the check, the page says so too: compare with the App's **Recent Deliveries** under its **Advanced** settings.

The page knows nothing of which repositories the App is installed on; GitHub shows that under the App's **Install App**. It remembers deliveries only since the server started. To use an App you already have, set its **Webhook URL** to `https://<your server>/api/github/webhook` and its **Webhook secret** to the one Pier made; the page lists the permissions and events.

**Disconnect** on the page removes the secret: deliveries are then refused, and the 2-minute rounds go on. **Make a new secret** replaces it, and the App's deliveries fail until you paste the new one into it.

The secret can come from the server's environment instead, as `PIER_GITHUB_WEBHOOK_SECRET` (at least 16 characters, such as the output of `openssl rand -hex 32`). The environment's wins, and while it is set the page makes none and says so. With Docker, add `PIER_GITHUB_WEBHOOK_SECRET: <secret>` to the `pier` service's `environment` in `compose.override.yaml` and run `docker compose up -d --wait`; a line in `.env` alone does not reach the container. With [compose.https.yaml](#a-server-on-another-machine), add `compose.override.yaml` to `COMPOSE_FILE` as well. On Fly, run `fly secrets set PIER_GITHUB_WEBHOOK_SECRET=<secret>`, which restarts the server. A secret made on the page before is not used while the variable is set, and is used again once the variable is removed, unless you delete it on the page.

Rounds never overlap, and one brought forward starts at least 15 seconds after the last ended. Five can be brought forward at once, then one every 2 minutes; past that, deliveries change nothing until the allowance refills. GitHub does not send a failed delivery again by itself, so a lost one costs at most the wait for the next ordinary round. To turn it off, choose **Disconnect** on the page, or remove the variable and restart the server.

## A database whose disk stalls

Leave this alone unless the server's log shows it. Postgres answers a commit once its log record is on disk. When that disk stalls, every write waits for it: `slow_request` lines of several seconds whose `query_max_phase` is `commit`, some with `row_lock` beside them, while reads stay fast and `checkout_max_waiting` stays 0.

`PIER_ASYNC_MESSAGE_COMMIT=1` on the server makes three kinds of request stop waiting for that flush: sending a message, reading a conversation, and marking it read. Postgres flushes their commits a moment later instead ([asynchronous commit](https://www.postgresql.org/docs/17/wal-async-commit.html)). Everything else waits as before, including approvals, permissions, Runs, and a send that also puts someone in a channel. Remove the variable and restart the server to go back.

What it costs: if Postgres crashes, or its machine loses power, commits it had not flushed yet are gone although the server answered them. That is normally the last fraction of a second, and during a stall everything those requests wrote since the stall began. A clean restart, a deploy and a migration lose nothing, and the database is never left inconsistent. After such a crash:

- Messages sent in that window are missing, and read positions are back where they were.
- A conversation hands out the lost message numbers again. A web page or a Run that already saw the lost message with that number can skip the new one. Reload open web pages. Stop the Runs that were under way in the conversations written to in that window and wake their agents again, so they read the conversation afresh.

## Notifications

Pier sends a reminder when a Task waits for your answer or approval, when an agent asks for your approval in a message, and when a message needs you: one that mentions you, one in your direct conversation with an agent, or a reply to your comment on a Doc. A mention in a Task that is done or canceled stays unread in Activity but sends nothing, and so does a mention in a Task that already waits for your answer or approval: its question reminded you. The number on the app icon and in the page title counts these things, each once, not unread messages. A reminder about a message comes a minute later, and not at all if you have read it by then; several messages in one conversation give one reminder. These are what Activity lists under **Waiting on you**.

Use **Later** in Activity or Decisions to put off a conversation. Choose 1 hour, 1 day or 1 week, or use **Custom** for whole hours, days or weeks up to 365 days. You get one reminder when the time is up if it still needs you. For a Task question or approval, or an approval in a message, **Someday** keeps the decision on the Decisions page with no reminder. The Task still waits on you and the agent sees your choice. Both kinds of Later stay out of the counts. Something new that needs you there brings the conversation back at once, except for mentions that go with a Task question. **Bring back** returns everything you put off in the conversation silently.

On iPhone and iPad, first add Pier to the Home Screen and open it there. On an HTTPS installation, open **Settings** at the bottom of the sidebar or from **More** on a phone. Under **Device notifications**, choose a lock-screen preview and select **Enable notifications**. A notification opens the Task, the message or the comment for the signed-in recipient. Signing out ends delivery for that installation. A sign-in lasts 30 days: from a week before it ends, the page offers **Sign in again**, which keeps this installation's notifications on and leaves open pages, drafts and uploads as they are. After a sign-in that ended or was signed out, the page offers **Turn back on** to the same person. Each account can enable notifications on up to 16 installations, with up to four sharing a sign-in. Turning off notifications on an installation frees its slot. Below the switch, Settings shows what became of your notifications over the last 7 days on all your devices: how many the push service accepted or refused, ended subscriptions it removed, how many it gave up on after retries, and how many times there was no device to notify. These counts keep no content and are kept for 30 days.

When much needs attention at once, the system keeps the first reminders in delivery order. Up to three reminders from one sender and twelve in total can await delivery to one person. The rest appear in the inbox and count toward the badge on the next delivery. Each minute the server admits up to 12 reminder events from one sender and 48 for one recipient, across all their devices.

Pier stores its VAPID identity with the subscriptions in Postgres. Include it in normal database backups. The server delivers directly over HTTPS to Apple, Google, Mozilla and Microsoft push services. By default it uses the instance's HTTPS origin as its VAPID contact. Operators can set `PIER_VAPID_SUBJECT` on the server to an operator contact URI, such as `mailto:admin@example.org`. A local test instance sending to Apple needs an externally valid contact URI.
