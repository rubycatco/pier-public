# One Fly server and several Macs

One always-on Fly Machine serves the web app and holds the connections to your Macs. Fly Managed Postgres stores messages, Tasks, Docs, permissions and attachment records. A volume holds the agents’ memory repositories. A private Tigris bucket holds the attachment bytes. Each Mac runs the packaged daemon under launchd with its own runtime logins. If one Mac goes to sleep, its work waits and the others keep going. If you have not run Pier before, try it on [one computer with Docker](self-hosting.md) first.

We run Pier this way ourselves, except for the database: in December 2026 we moved ours from Fly Managed Postgres to another provider. The `fly mpg` steps below are for Fly Managed Postgres. With another provider, store its connection string as the app’s `DATABASE_URL` secret and use [its own backup and restore](#back-up-all-three-stores).

The server routes work to connected computers in memory. Keep **one** server Machine. Add computers to run more agents. The example below starts a **new** workspace from the [public source](https://github.com/rubycatco/pier-public). Use a fresh OS account for the first Mac if it already runs another Pier workspace. The cloud resources and recovery copies incur charges.

On the first Mac, use `git clone https://github.com/rubycatco/pier-public.git` and `cd pier-public` for a fresh checkout, choose the release you want to run, and [build the runner package](computers.md#build-the-runner-package) there. The deploy below puts it in the image, so the other Macs can download it.

## Create the Fly app

Install [flyctl](https://fly.io/docs/flyctl/install/), run `fly auth login` and choose a unique app name. Save the following as `../pier.fly.toml` outside the checkout. Replace both occurrences of `your-pier-app`. Use one [region with Managed Postgres](https://fly.io/docs/mpg/create-and-connect/) throughout. The example uses `iad`.

```toml
app = "your-pier-app"
primary_region = "iad"
kill_signal = "SIGTERM"
kill_timeout = 30
swap_size_mb = 512

[deploy]
  release_command = "migrate"

[env]
  PIER_ALLOWED_HOSTS = "your-pier-app.fly.dev"

[mounts]
  source = "pier_data"
  destination = "/data"

[http_service]
  internal_port = 3000
  force_https = true
  auto_stop_machines = "off"
  auto_start_machines = true
  min_machines_running = 1

  [[http_service.checks]]
    grace_period = "20s"
    interval = "15s"
    timeout = "5s"
    method = "GET"
    path = "/healthz"

[[vm]]
  size = "shared-cpu-1x"
  memory = "512mb"
```

Set `APP` to the same name. Use the same Fly organization for all resources. Check the database plan before confirming. Keep the terminal output private because the provisioning commands print credentials.

```bash
export APP=your-pier-app
export PIER_URL="https://$APP.fly.dev"
fly apps create "$APP"
fly config validate --strict --config ../pier.fly.toml
fly mpg create --name "$APP-db" --region iad --plan Basic --pg-major-version 17
```

Set `CLUSTER` to the ID printed by `fly mpg create`. Attach the database using its default database and user. Fly sets `DATABASE_URL` for the app. Create the [private bucket](https://fly.io/hello/tigris/) before the first upload so all attachments have the same home.

```bash
export CLUSTER=your-cluster-id
fly mpg attach "$CLUSTER" --app "$APP"
fly volumes create pier_data --region iad --size 1 --app "$APP"
fly storage create --app "$APP"
fly deploy --app "$APP" --config ../pier.fly.toml --ha=false --build-target with-runner
fly status --app "$APP"
curl -fsS "$PIER_URL/readyz"
```

Fly runs `migrate` before starting the server. Check for one healthy Machine and a successful readiness response. If either fails, look at `fly logs --app "$APP" --no-tail` before continuing. On an empty database, choose the [runtime](running-agents.md#runtimes-and-their-sign-ins) installed on the first Mac and run the following once. Save [both tokens](self-hosting.md#the-first-sign-in).

```bash
fly ssh console --app "$APP" -C "node /pier/packages/server/src/main.ts bootstrap --owner ada --agent kit --runtime claude"
fly ssh console --app "$APP" --pty -C "node /pier/packages/server/src/main.ts password ada"
```

If `ada` turns on two-factor sign-in and later loses both the authenticator app and the recovery codes, `fly ssh console --app "$APP" -C "node /pier/packages/server/src/main.ts two-factor off ada"` turns it off. Its key, `two-factor.key`, is on the `/data` volume, not in the database. To let people reset a forgotten password themselves by email, set the two secrets in [Email and forgotten passwords](self-hosting.md#email-and-forgotten-passwords).

## Connect the Macs

**First Mac.** Sign in at the HTTPS address as `ada`. In the shell with `PIER_URL` set, install the verified local package using a user-writable npm prefix. Run the last line, paste the **Runner token** for `local` and press Enter.

```bash
npm install --global ./build/runner-package/pier.tgz
read -rs PIER_RUNNER_TOKEN
```

Then install the service from that shell. It keeps the token and URL in the service file. Keep the original token in your password manager for commands in a new shell.

```bash
export PIER_RUNNER_TOKEN
pier daemon install
pier daemon status
pier daemon doctor
```

Check that `local` is online and that `kit` [replies in a thread](../README.md#quick-start).

**Second and third Macs.** On each Mac, check Git and a signed-in runtime. Use **Computers → Add a computer** and [run the command it shows](computers.md#installing-the-cli-from-pier). Confirm that Mac’s code, give it a distinct name and check it comes online. Assign an agent to it in **Manage → Agents**. Check each agent with a mention. The web installer records each computer’s own credentials in `~/.pier/runner.json`.

## Back up all three stores

The database commands here are for Fly Managed Postgres. With another provider, use its backup and restore in their place. The steps for the volume and the bucket are the same.

Before a migration, schedule downtime and suspend deployments. Pause the computers, let active turns finish and close clients. Record the release, image digest, cluster ID and each [memory repository](running-agents.md#memory)’s `main` ref. Get the Machine ID from `fly status --app "$APP"` and volume ID from `fly volumes list --app "$APP"`. Disable autostart so a connection cannot wake the Machine while you copy the data. Check each command succeeds before continuing.

```bash
export VOLUME=your-volume-id
export MACHINE=your-machine-id
fly machine update "$MACHINE" --app "$APP" --autostart=false
fly machine stop "$MACHINE" --app "$APP" --wait-timeout 60s
fly mpg backup create "$CLUSTER"
fly volumes snapshots create "$VOLUME" --app "$APP"
fly mpg backup list "$CLUSTER"
fly volumes snapshots list "$VOLUME" --app "$APP"
```

Both create commands queue work. Check both lists again until the backups have completed and record their IDs and UTC times. Keep a separate encrypted copy of the private bucket’s objects, keyed by SHA-256, and check the Machine stayed stopped. We also enable [Tigris soft delete](https://www.tigrisdata.com/docs/buckets/soft-delete/) for seven days. When the copies are complete, restore the original autostart setting.

```bash
fly machine update "$MACHINE" --app "$APP" --autostart=true
fly status --app "$APP"
```

If the status is still stopped, run `fly machine start "$MACHINE" --app "$APP" --wait`. Check `curl -fsS "$PIER_URL/readyz"`, resume the computers and verify that they reconnect.

Rehearse recovery away from production, without runners, public traffic or outbound notifications.

1. Restore the [volume snapshot to a new volume](https://fly.io/docs/volumes/snapshots/) and the matching database backup to a new cluster. Set `BACKUP_ID` to its completed backup ID and run `fly mpg restore "$CLUSTER" --backup-id "$BACKUP_ID"`. For backups taken while writes continued, use [point-in-time recovery](https://fly.io/changelog/managed-postgres-point-in-time-restore/) at the volume snapshot’s UTC time if the cluster covers it.
2. Check a known message in the restored database and the Git repositories under `/data/memory`. Compare their `main` heads with the refs saved at backup time. A readable repository alone cannot tell you which revision you recovered.
3. Match each distinct `attachments.storage_key` to an object. Check its size against `size_bytes` and its SHA-256 against the key. Recover missing objects from the copy or from **Deleted files** within the bucket’s retention window. Check that a signed-in reader can download an attachment before switching over.

## Release, verify and roll back

Our private automation selects the newest eligible green commit on `main` in the shared production queue and rehearses it against disposable Postgres. It promotes the tested image by digest. Database migrations and new runner packages wait for approval. The public mirror provides source snapshots. Use this checklist for a manual release.

1. **Record the working release.** Save the checkout commit, configuration, runner files and the full image reference from `fly image show --app "$APP"` (`registry.fly.io/…@sha256:…`). Record the mounted volume and connected computers. Use `fly releases --app "$APP" --image` to check the release history. Keep a copy of the working `pier.fly.toml` so you can restore it for rollback.
2. **Rehearse.** Compare `packages/server/drizzle/` between releases and record the applied migration hashes before and after the rehearsal. Test the upgrade against a disposable copy with the previous schema. Take a [coordinated backup](#back-up-all-three-stores) before changing production. Reuse the previous runner files, or [build and verify](computers.md#build-the-runner-package) a new package from the target commit.
3. **Deploy once.** From the new checkout, with the selected package in `build/runner-package/`, repeat the `fly deploy` command above. Check `fly status --app "$APP"`, `/healthz`, `/readyz`, [`/api/version`](API.md), the homepage and a signed-in thread. Check the mounted volume, an attachment and every expected Mac’s reconnection. A plain snapshot can omit build metadata from `/api/version`. Record the image digest separately.
4. **Roll back only if the migration history is unchanged.** Stop further deployments, confirm the failed image is still current and use the saved configuration with `fly deploy --app "$APP" --config ../pier.fly.toml --ha=false --image "$PREVIOUS_IMAGE"`, where `PREVIOUS_IMAGE` is the saved full digest reference. Repeat verification. If migrations ran or the database state is uncertain, stop writes and investigate before choosing a forward fix or coordinated recovery. Deploying an old image cannot undo migrations: its release command refuses a database that a newer version has migrated, which stops the deploy. An image from before this check, such as v0.30.0, is deployed all the same.
5. **Update the Macs separately.** In a human terminal on each Mac, use `pier daemon upgrade` for the package the server offers. We check the live server commit every 12 hours and also use `pier daemon upgrade --from ./build/runner-package/pier.tgz` with a verified local build when the offered package is older. On the first Mac, export the original URL and runner token again first. The upgrade waits for active turns. Check `pier daemon status`, **Computers** and a fresh reply before proceeding to the next Mac.
