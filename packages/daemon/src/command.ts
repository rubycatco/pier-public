/**
 * `pier daemon …`: runs this machine's agents, and installs, inspects and removes the service
 * that keeps them running. In the npm package the CLI loads this module only for `pier daemon`,
 * so the commands agents call many times a turn start no faster or slower for it. From a checkout,
 * `main.ts` calls it, and `pnpm --filter @pier/daemon start` is `run`.
 */

import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { MAX_IDLE_STOP_MINUTES, RUNNER_PROTOCOLS, verbOf, type PierVerb } from "@pier/shared/protocol";

import { currentBuild, type Build } from "./build.ts";
import { startDaemon } from "./daemon.ts";
import { login, readSavedRunner, savedRunnerPath } from "./link/login.ts";
import { ORPHAN_LIMIT_MS } from "./runs/host/runProcess.ts";
import { endExecs } from "./execs/endExecs.ts";
import { endRunProcesses } from "./runs/host/endRunProcesses.ts";
import type { ServiceManager } from "./service/serviceManager.ts";
import { readService, removeServiceFiles, systemService, writeService } from "./service/services.ts";
import { claimHome, runningDaemon } from "./service/pidFile.ts";
import { UPGRADE_LIMITS, upgrade, type SelfReport } from "./service/upgrade.ts";
import { holdingUpgradeLock, realPorts, UpgradeRefusal } from "./service/upgradePorts.ts";
import { currentEntry, currentVersion, keepVersion, keptVersions, pointCurrent } from "./service/versions.ts";

/** How long Runs go on without a daemon. */
const ORPHAN_LIMIT_MINUTES = ORPHAN_LIMIT_MS / 60_000;

export const DAEMON_HELP = `Usage: pier daemon <command>

  run                 Run this machine's agents in the foreground; what the service runs. Stop with Ctrl-C:
                      its Runs go on for the next daemon to take over, and stop by themselves when none
                      has come for ${ORPHAN_LIMIT_MINUTES} minutes
  login               Add this computer to the server at PIER_URL: shows a link and a code for an owner
                      to approve in the web page, then keeps the runner token in PIER_HOME
  install [NAME...]   Keep this version in PIER_HOME/runner/versions, make it the current one, and run it
                      as a service, a launchd agent on macOS or a systemd user service on Linux: now, at
                      every login (on Linux, at boot with lingering on), and again whenever it exits. Takes
                      this shell's PATH along, which must reach node and the agents' runtimes (claude,
                      codex, agy), and the variables NAMEd, such as ANTHROPIC_API_KEY; nothing else.
                      Run again, it takes the PATH anew and keeps the variables NAMEd before; to drop
                      them, uninstall first
      --no-service      only keep the version and make it current, for running
                        PIER_HOME/runner/current/dist/pier.js daemon run under a supervisor of your own
      --replace         replace a service this command did not install, such as one running a checkout.
                        Its agents are stopped at once, mid-turn or not
  upgrade [NAME...]   Change to the version the server offers without cutting a turn short: install it beside
                      this one, pause this computer on the server, wait for the daemon to finish what it is
                      doing, stop it, start the new version, and resume the computer once that version has
                      connected. Goes back to the old version when the new one does not connect. Run it in a
                      terminal; it waits. Where it sets the service up first (from a daemon run by hand or a
                      checkout's), the service is given the variables NAMEd, as install does
      --from <file>     install this package file (npm pack) instead of the server's
      --wait <minutes>  how long the daemon may take to finish (default 15). Past it, nothing changes, and
                        what is still running is listed
  version             What this version is: the version, its commit, and the protocol versions it speaks
      --json            as JSON
  uninstall           Stop the service and remove it. The versions kept stay
  status              The service, the version that is current, and the versions kept
  logs                The daemon's log, PIER_HOME/daemon.log
      -n, --lines <n>   the last n lines (default 50)
      -f, --follow      keep printing what is added
  doctor              Check what the daemon needs: Node, a runner token, the server, the runtimes, the service

The daemon reads its settings from the environment:

  PIER_URL            The server (default: the one logged in to, else http://127.0.0.1:3000).
  PIER_HOME           Where the daemon keeps its state and each agent's directory (default ~/.pier).
  PIER_RUNNER_TOKEN   A runner token, such as \`pier-server bootstrap\` printed. Not needed after login.
  PIER_MEMORY_TIDY_DAYS
                      How often each agent is given a turn to tidy its memory, when it has changed
                      (default 7; 0: never).
  PIER_IDLE_STOP_MINUTES
                      Stop an agent's runtime after this many minutes without a turn (default 60,
                      at most 10080; 0: never). Settings can override this default for new Runs.

Agents run as you, with your logins and without asking before they act.`;

export interface DaemonCommandOptions {
  readonly build?: Build;
  /** The service manager; by default this platform's, none where Pier has none. */
  readonly service?: ServiceManager | null;
  readonly platform?: NodeJS.Platform;
  readonly print?: (line: string) => void;
  readonly printError?: (line: string) => void;
}

const EXIT = { done: 0, failed: 1, usage: 2 } as const;

/** Commands that start, stop or replace the daemon: an agent running one would pull the floor from under its own turn. */
const NOT_IN_A_RUN: ReadonlySet<PierVerb<"daemon">> = new Set(["run", "login", "install", "upgrade", "uninstall"]);

const DEFAULT_URL = "http://127.0.0.1:3000";
/** Runtimes the daemon can drive; at least one must be on the service's PATH. */
const RUNTIME_COMMANDS = ["claude", "codex", "agy", "pi", "kimi", "dsh", "mcode", "grok"] as const;
/** Variables install takes along by itself, or must not take from a name. */
const SET_BY_INSTALL = new Set(["PATH", "PIER_URL", "PIER_RUNNER_TOKEN", "PIER_HOME"]);

class Refusal extends Error {
  readonly exitCode: number;

  constructor(message: string, exitCode: number = EXIT.failed) {
    super(message);
    this.exitCode = exitCode;
  }
}

interface Context {
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly build: Build;
  readonly pierHome: string;
  readonly platform: NodeJS.Platform;
  /** This platform's service manager, or undefined where Pier has none. */
  readonly service: () => ServiceManager | undefined;
  readonly print: (line: string) => void;
  readonly printError: (line: string) => void;
}

export async function daemonCommand(args: readonly string[], env: NodeJS.ProcessEnv, options: DaemonCommandOptions = {}): Promise<number> {
  const print = options.print ?? ((line: string) => process.stdout.write(`${line}\n`));
  const printError = options.printError ?? ((line: string) => process.stderr.write(`${line}\n`));
  const [name, ...rest] = args;
  if (name === undefined || name === "help" || args.includes("--help") || args.includes("-h")) {
    print(DAEMON_HELP);
    return EXIT.done;
  }
  const verb = verbOf("daemon", name);
  if (verb === undefined) {
    printError(`pier daemon: "${name}" is not a daemon command.\nRun \`pier daemon --help\` for usage.`);
    return EXIT.usage;
  }
  if (NOT_IN_A_RUN.has(verb) && env.PIER_RUN_ID !== undefined && env.PIER_RUN_ID !== "") {
    printError(
      `pier daemon: ${name} starts, stops or replaces the daemon this Run runs under, which would end the turn that asked. ` +
        "Ask a person to run it in a terminal of this machine.",
    );
    return EXIT.usage;
  }

  const platform = options.platform ?? process.platform;
  let cachedService: ServiceManager | null | undefined;
  const context: Context = {
    args: rest,
    env,
    build: options.build ?? currentBuild(),
    // Absolute: the service runs in another directory.
    pierHome: resolve(env.PIER_HOME || join(homedir(), ".pier")),
    platform,
    service: () => (cachedService ??= options.service === undefined ? (systemService(platform) ?? null) : options.service) ?? undefined,
    print,
    printError,
  };
  try {
    return await COMMANDS[verb](context);
  } catch (error) {
    const isUsage = error instanceof TypeError && String((error as { code?: unknown }).code).startsWith("ERR_PARSE_ARGS");
    const exitCode = error instanceof Refusal ? error.exitCode : isUsage ? EXIT.usage : EXIT.failed;
    printError(`pier daemon: ${error instanceof Error ? error.message : String(error)}`);
    return exitCode;
  }
}

const COMMANDS: Record<PierVerb<"daemon">, (context: Context) => Promise<number>> = {
  run,
  login: loginCommand,
  install,
  upgrade: upgradeCommand,
  version: versionCommand,
  uninstall,
  status,
  logs,
  doctor,
};

// --- run and login ---

async function loginCommand({ args, env, pierHome, build, print }: Context): Promise<number> {
  if (args.length > 0) throw new Refusal(`login takes no arguments, not "${args.join(" ")}".`, EXIT.usage);
  const serverUrl = (env.PIER_URL || undefined) ?? DEFAULT_URL;
  const runner = await login({ serverUrl, pierHome, machine: hostname(), show: print });
  print(`\nThis computer is runner ${runner.runner_name} of ${serverUrl}; its token is in ${savedRunnerPath(pierHome)}.`);
  print(
    build.packaged
      ? "Start the daemon: pier daemon install, or pier daemon run in the foreground."
      : "Start the daemon: pnpm --filter @pier/daemon start, or deploy/launchd/pier-daemon.sh install on macOS.",
  );
  return EXIT.done;
}

async function run({ args, env, pierHome, build, print }: Context): Promise<number> {
  if (args.length > 0) throw new Refusal(`run takes no arguments, not "${args.join(" ")}".`, EXIT.usage);
  const idleStopMinutes = env.PIER_IDLE_STOP_MINUTES?.trim() || undefined;
  if (idleStopMinutes !== undefined && (!/^\d+(\.\d+)?$/.test(idleStopMinutes) || Number(idleStopMinutes) > MAX_IDLE_STOP_MINUTES)) {
    throw new Refusal(
      `PIER_IDLE_STOP_MINUTES must be a number of minutes up to ${MAX_IDLE_STOP_MINUTES}, such as 60, or 0 for never; it is ${idleStopMinutes}.`,
      EXIT.usage,
    );
  }
  const tidyDays = env.PIER_MEMORY_TIDY_DAYS === undefined || env.PIER_MEMORY_TIDY_DAYS === "" ? undefined : Number(env.PIER_MEMORY_TIDY_DAYS);
  if (tidyDays !== undefined && !(Number.isFinite(tidyDays) && tidyDays >= 0)) {
    throw new Refusal(`PIER_MEMORY_TIDY_DAYS must be a number of days, 0 or more, not "${env.PIER_MEMORY_TIDY_DAYS}".`, EXIT.usage);
  }

  const { serverUrl, runnerToken } = await runnerLogin(env, pierHome, build);
  // Before the daemon starts any process, each of which would be given it too.
  const tokenFromEnvironment = Boolean(env.PIER_RUNNER_TOKEN);
  delete env.PIER_RUNNER_TOKEN;
  if (!existsSync(build.cliEntry)) {
    throw new Refusal(
      build.packaged
        ? `${build.cliEntry} does not exist: this installation of the package is broken. Install it again.`
        : `${build.cliEntry} does not exist. Build the pier command first: pnpm --filter @pier/cli build`,
    );
  }
  await claimHome(pierHome).catch((error: unknown) => {
    throw new Refusal(error instanceof Error ? error.message : String(error));
  });

  const daemon = await startDaemon({
    serverUrl,
    runnerToken,
    tokenFromEnvironment,
    pierHome,
    cliEntry: build.cliEntry,
    runProcess: { processEntry: build.processEntry },
    version: build.version,
    buildSha: build.sha,
    ...(tidyDays === undefined ? {} : { memoryTidyIntervalMs: tidyDays * 24 * 60 * 60 * 1000 }),
    ...(idleStopMinutes === undefined ? {} : { idleLimitMs: Math.round(Number(idleStopMinutes) * 60_000) }),
  });
  if (daemon.recoveredRunIds.length > 0) {
    print(`Cleaned up after ${daemon.recoveredRunIds.length} Runs an earlier daemon left behind.`);
  }
  print(`Pier daemon ${build.version} started for ${serverUrl}; state in ${pierHome}; its Runs call ${build.cliEntry}.`);

  let stopping = false;
  const shutDown = (signal: string): void => {
    if (stopping) return;
    stopping = true;
    print(`${signal} received: the daemon stops. Its Runs go on for the next daemon, and stop by themselves when none has come for ${ORPHAN_LIMIT_MINUTES} minutes.`);
    // The process must not outlive its welcome: the Runs are in processes of their own, and the next daemon finds them.
    setTimeout(() => process.exit(1), 20_000).unref();
    void daemon.close().then(() => process.exit(0));
  };
  process.on("SIGTERM", () => shutDown("SIGTERM"));
  process.on("SIGINT", () => shutDown("SIGINT"));
  // Runs until a signal ends the process.
  return new Promise<number>(() => {});
}

/** The server and runner token the daemon uses, from the environment or from login. */
async function runnerLogin(env: NodeJS.ProcessEnv, pierHome: string, build: Build): Promise<{ serverUrl: string; runnerToken: string }> {
  const envUrl = env.PIER_URL === "" ? undefined : env.PIER_URL;
  const saved = env.PIER_RUNNER_TOKEN ? undefined : await readSavedRunner(pierHome);
  const runnerToken = env.PIER_RUNNER_TOKEN || saved?.runner_token;
  const howToLogin = build.packaged ? "pier daemon login" : "pnpm --filter @pier/daemon start login";
  if (runnerToken === undefined) {
    throw new Refusal(`This computer has no runner token. Run ${howToLogin}, or set PIER_RUNNER_TOKEN to the one pier-server bootstrap printed.`);
  }
  if (saved !== undefined && envUrl !== undefined && envUrl !== saved.server_url) {
    throw new Refusal(`This computer logged in to ${saved.server_url}, not PIER_URL ${envUrl}. Run ${howToLogin} again, or unset PIER_URL.`);
  }
  return { serverUrl: envUrl ?? saved?.server_url ?? DEFAULT_URL, runnerToken };
}

// --- the service ---

function packagedOnly(build: Build, what: string): string {
  if (build.packaged && build.packageRoot !== undefined) return build.packageRoot;
  throw new Refusal(`${what} is for the installed package. From a checkout, use deploy/launchd/pier-daemon.sh.`, EXIT.usage);
}

async function install(context: Context): Promise<number> {
  const { args, env, pierHome, build, platform, print } = context;
  const { values, positionals: names } = parseArgs({
    args: [...args],
    options: { "no-service": { type: "boolean" }, replace: { type: "boolean" } },
    allowPositionals: true,
  });
  const packageRoot = packagedOnly(build, "install");
  const withService = values["no-service"] !== true;
  const service = withService ? context.service() : undefined;
  if (withService) {
    const ownSupervisor = `Use install --no-service, then run ${currentEntry(pierHome)} daemon run under a supervisor of your own.`;
    if (service === undefined) throw new Refusal(`install sets up a service on macOS (launchd) and Linux (systemd), not on ${platform}. ${ownSupervisor}`, EXIT.usage);
    const unavailable = await service.unavailable();
    if (unavailable !== undefined) throw new Refusal(unavailable);
  }

  // Everything that can be wrong is checked before anything changes.
  const environment: Record<string, string> = { PATH: env.PATH ?? "" };
  if (withService) {
    if (env.PIER_RUNNER_TOKEN && !env.PIER_URL) throw new Refusal("Set PIER_URL to the server the runner token is for, such as https://pier.example", EXIT.usage);
    // What the service's daemon will check when it starts: a token, and a PIER_URL that agrees with the login.
    await runnerLogin(env, pierHome, build);
    for (const name of ["PIER_URL", "PIER_RUNNER_TOKEN"]) {
      const value = env[name];
      if (value) environment[name] = value;
    }
    environment.PIER_HOME = pierHome;
    Object.assign(environment, namedVariables(env, names));
  } else if (names.length > 0) {
    throw new Refusal("--no-service installs no service to take variables to.", EXIT.usage);
  }
  const kept: string[] = [];
  if (service !== undefined) {
    // A daemon started by hand, or from a checkout, would meet this one on the same home and token.
    const other = await runningDaemon(pierHome);
    if (other !== undefined && other !== (await service.state())?.pid) {
      throw new Refusal(`A daemon not run by this service, process ${other}, runs on ${pierHome}. Stop it first, then install.`);
    }
    const existing = await readService(service);
    if (existing !== undefined && !existing.ours && values.replace !== true) {
      throw new Refusal(
        `${service.path} is there, written by something else, and runs: ${existing.program.join(" ")}\n` +
          "Replacing it stops that daemon and its agents at once, mid-turn or not. Run install again with --replace to do so.",
      );
    }
    // Installing again to take a new PATH must not drop what was named the first time.
    for (const [name, value] of Object.entries(existing?.ours === true ? existing.environment : {})) {
      if (SET_BY_INSTALL.has(name) || environment[name] !== undefined) continue;
      environment[name] = value;
      kept.push(name);
    }
  }

  const versionDirectory = await keepVersion({ pierHome, version: build.version, packageRoot });
  await pointCurrent(pierHome, versionDirectory);
  if (service === undefined) {
    print(`Version ${build.version} is current, in ${versionDirectory}.`);
    print(`Run it with: ${process.execPath} ${currentEntry(pierHome)} daemon run`);
    return EXIT.done;
  }

  await writeServiceFile(service, pierHome, environment);
  // Replace a daemon installed before, rather than run two.
  await service.bootout();
  await service.bootstrap();
  print(`Installed ${service.label} with version ${build.version}: the daemon runs now and at every login, and is restarted when it exits.`);
  if (kept.length > 0) print(`Kept the variables named before: ${kept.join(", ")}.`);
  for (const caveat of await service.caveats()) print(caveat);
  print(`Log: pier daemon logs -f (${join(pierHome, "daemon.log")})`);
  return EXIT.done;
}

/** The variables NAMEd for the service, from this shell; those install sets itself are left out. */
function namedVariables(env: NodeJS.ProcessEnv, names: readonly string[]): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const name of names) {
    if (SET_BY_INSTALL.has(name)) continue;
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Refusal(`Not a variable name: ${name}`, EXIT.usage);
    const value = env[name];
    if (value === undefined) throw new Refusal(`${name} is not exported in this shell.`);
    environment[name] = value;
  }
  return environment;
}

/** Writes the service that runs `current` with these variables, readable by its owner only. */
async function writeServiceFile(service: ServiceManager, pierHome: string, environment: Readonly<Record<string, string>>): Promise<void> {
  await writeService(service, service.label, {
    node: process.execPath,
    entry: currentEntry(pierHome),
    pierHome,
    environment,
    logFile: join(pierHome, "daemon.log"),
  });
}

// --- upgrade ---

async function versionCommand({ args, build, print }: Context): Promise<number> {
  const { values, positionals } = parseArgs({ args: [...args], options: { json: { type: "boolean" } }, allowPositionals: true });
  if (positionals.length > 0) throw new Refusal(`version takes no arguments, not "${positionals.join(" ")}".`, EXIT.usage);
  const report: SelfReport = { version: build.version, sha: build.sha, protocols: RUNNER_PROTOCOLS };
  if (values.json === true) print(JSON.stringify(report));
  else print(`${report.version}${report.sha === undefined ? "" : ` (${report.sha})`}, protocol ${report.protocols.join(", ")}`);
  return EXIT.done;
}

/** What became of the old version an upgrade went back to. */
const wentBack = ({ reconnected, restored }: { readonly reconnected: boolean; readonly restored: boolean }, resumeHint: string): string =>
  restored
    ? "The old version has connected again and takes work."
    : reconnected
      ? `The old version has connected again, but the server could not be told to lift the pause, so it takes no work yet. ${resumeHint}`
      : `The old version has not connected again either: start it and look at pier daemon logs. ${resumeHint}`;

/** How long `--wait` may be: a day. */
const MAX_WAIT_MINUTES = 24 * 60;

async function upgradeCommand(context: Context): Promise<number> {
  const { args, env, pierHome, build, platform, print, printError } = context;
  const { values, positionals } = parseArgs({
    args: [...args],
    options: { from: { type: "string" }, wait: { type: "string" } },
    allowPositionals: true,
  });
  // Checked now, before anything changes; used only where the service is written for the first time.
  const named = namedVariables(env, positionals);
  const service = context.service();
  if (service === undefined) throw new Refusal(`upgrade changes the version a service runs: launchd's on macOS, systemd's on Linux, not ${platform}'s.`, EXIT.usage);
  const waitMinutes = values.wait === undefined ? undefined : Number(values.wait);
  if (waitMinutes !== undefined && !(Number.isFinite(waitMinutes) && waitMinutes > 0 && waitMinutes <= MAX_WAIT_MINUTES)) {
    throw new Refusal(`--wait takes a number of minutes up to ${MAX_WAIT_MINUTES}, not "${values.wait}".`, EXIT.usage);
  }
  const from = values.from === undefined ? undefined : resolve(values.from);
  if (from !== undefined && !existsSync(from)) throw new Refusal(`${from} does not exist.`, EXIT.usage);
  const { serverUrl, runnerToken } = await runnerLogin(env, pierHome, build);
  const resumeHint = `Resume it on the Computers page: ${new URL("/#/manage?section=computers", serverUrl).href}`;

  // Ctrl-C lifts the pause while the old daemon still runs, and leaves the computer as it was. Once it is stopped,
  // the upgrade runs to its end, which starts a daemon again either way.
  const calledOff = new AbortController();
  let firm = false;
  const callOff = (): void => {
    if (firm) {
      printError("The old daemon is stopped: the upgrade cannot be called off now, and ends with a daemon running, the new one or the old.");
      return;
    }
    printError("Calling the upgrade off.");
    calledOff.abort();
  };
  process.on("SIGINT", callOff);
  process.on("SIGTERM", callOff);
  try {
    const outcome = await holdingUpgradeLock(pierHome, () =>
      upgrade(
        realPorts({
          serverUrl,
          runnerToken,
          pierHome,
          from,
          service,
          signal: calledOff.signal,
          // Checked and set at once: a Ctrl-C that came first, while the last answers of a wait were read, still holds.
          beyondCallingOff: () => {
            if (calledOff.signal.aborted) return false;
            firm = true;
            return true;
          },
          print,
          // A first move from a checkout's service, or a daemon started by hand: the variables it had, else this shell's.
          writeService: async () => {
            const kept = (await readService(service))?.environment ?? {};
            const environment: Record<string, string> = { PATH: env.PATH ?? "", ...kept, ...named, PIER_HOME: pierHome };
            for (const name of ["PIER_URL", "PIER_RUNNER_TOKEN"]) {
              const value = env[name];
              if (value && environment[name] === undefined) environment[name] = value;
            }
            await writeServiceFile(service, pierHome, environment);
          },
        }),
        { ...UPGRADE_LIMITS, ...(waitMinutes === undefined ? {} : { waitMs: Math.round(waitMinutes * 60_000) }) },
      ),
    );
    switch (outcome.kind) {
      case "upgraded":
        if (outcome.stillPaused !== undefined) {
          printError(`Upgraded from ${outcome.from ?? "a checkout"} to ${outcome.to}, but the server could not be told to lift the pause, so the computer takes no work yet.`);
          printError(resumeHint);
          return EXIT.failed;
        }
        print(
          outcome.from === outcome.to
            ? `${outcome.to} runs as the service now: the server has it, and the computer takes work again.`
            : `Upgraded from ${outcome.from ?? "a checkout"} to ${outcome.to}: the server has it, and the computer takes work again.`,
        );
        return EXIT.done;
      case "already":
        print(`${outcome.version} runs already. Nothing changed.`);
        return EXIT.done;
      case "refused":
        throw new Refusal(outcome.stillPaused === undefined ? outcome.reason : `${outcome.reason}\nThe pause could not be lifted, so the computer takes no work yet. ${resumeHint}`);
      case "timed_out":
        printError(`The daemon did not come to rest in time, so nothing changed:\n${outcome.busy.map((line) => `  ${line}`).join("\n")}`);
        printError(outcome.stillPaused === undefined ? "It takes work again. Try again later, or with a longer --wait." : `But the pause could not be lifted, so it takes no work yet. ${resumeHint}`);
        return EXIT.failed;
      case "not_ended":
        printError(
          `The daemon came to rest and stopped its Runs, but the server has not ended these, so nothing changed:\n${outcome.open.map((line) => `  ${line}`).join("\n")}`,
        );
        printError(
          outcome.stillPaused === undefined
            ? "It takes work again, and their sessions are resumed with the next message. Try again in a while."
            : `But the pause could not be lifted, so it takes no work yet. ${resumeHint}`,
        );
        return EXIT.failed;
      case "pause_lifted":
        printError(`The pause was lifted by ${outcome.by} meanwhile, so nothing changed.`);
        return EXIT.failed;
      case "rolled_back":
        printError(`${outcome.reason}: back to the version before.`);
        printError(wentBack(outcome, resumeHint));
        return EXIT.failed;
      case "held_back":
        printError(`The old daemon went with these still open on the server, so the new version was not started:\n${outcome.open.map((line) => `  ${line}`).join("\n")}`);
        printError(wentBack(outcome, resumeHint));
        return EXIT.failed;
    }
  } catch (error) {
    if (error instanceof UpgradeRefusal) throw new Refusal(error.message);
    if (calledOff.signal.aborted) throw new Refusal("Called off.");
    throw error;
  } finally {
    process.removeListener("SIGINT", callOff);
    process.removeListener("SIGTERM", callOff);
  }
}

async function uninstall({ args, pierHome, platform, service: serviceOf, print }: Context): Promise<number> {
  if (args.length > 0) throw new Refusal(`uninstall takes no arguments, not "${args.join(" ")}".`, EXIT.usage);
  const service = serviceOf();
  if (service === undefined) throw new Refusal(`There is no service to remove: Pier sets one up on macOS and Linux, not on ${platform}.`, EXIT.usage);
  await service.bootout();
  await removeServiceFiles(service);
  // No daemon takes its Runs over: each stops as the daemon's going stopped it before Runs had processes (T-1138).
  const ended = [`${await endRunProcesses(pierHome)} Run(s)`, `${await endExecs(pierHome)} called model(s)`].filter((what) => !what.startsWith("0 "));
  print(`Removed ${service.label}; the daemon is stopped${ended.length > 0 ? `, and ${ended.join(" and ")} with it` : ""}. The versions in the runner directory stay.`);
  return EXIT.done;
}

async function status({ args, pierHome, build, service: serviceOf, print }: Context): Promise<number> {
  if (args.length > 0) throw new Refusal(`status takes no arguments, not "${args.join(" ")}".`, EXIT.usage);
  print(`This command:  ${build.version}${build.packaged ? "" : " (from a checkout)"}`);
  const current = await currentVersion(pierHome);
  print(`Current:       ${current ?? "none; pier daemon install makes one"}`);
  const kept = await keptVersions(pierHome);
  if (kept.length > 0) print(`Kept:          ${kept.join(", ")}`);
  const service = serviceOf();
  if (service !== undefined) {
    const installed = await readService(service);
    if (installed === undefined) {
      print("Service:       not installed");
    } else {
      const state = await service.state();
      const how = state === undefined ? "not loaded" : state.running ? `running, pid ${state.pid ?? "unknown"}` : "loaded, not running";
      print(`Service:       ${service.label}, ${how}${installed.ours ? "" : " (not installed by pier daemon install)"}`);
      print(`Runs:          ${installed.program.join(" ")}`);
    }
  }
  print(`Log:           ${join(pierHome, "daemon.log")}`);
  return EXIT.done;
}

async function logs({ args, pierHome }: Context): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...args],
    options: { lines: { type: "string", short: "n", default: "50" }, follow: { type: "boolean", short: "f" } },
    allowPositionals: true,
  });
  if (positionals.length > 0) throw new Refusal(`logs takes no names, not "${positionals.join(" ")}".`, EXIT.usage);
  if (!/^\d+$/.test(values.lines)) throw new Refusal(`--lines takes a number, not "${values.lines}".`, EXIT.usage);
  const file = join(pierHome, "daemon.log");
  if (!existsSync(file)) throw new Refusal(`${file} does not exist: the daemon has not run as a service here.`);
  const tail = spawn("tail", ["-n", values.lines, ...(values.follow === true ? ["-F"] : []), file], { stdio: "inherit" });
  return new Promise((done) => {
    tail.on("error", () => done(EXIT.failed));
    tail.on("exit", (code) => done(code ?? EXIT.done));
  });
}

// --- doctor ---

interface Finding {
  readonly ok: boolean | "warn";
  readonly text: string;
}

async function doctor({ args, env, pierHome, build, service: serviceOf, print }: Context): Promise<number> {
  if (args.length > 0) throw new Refusal(`doctor takes no arguments, not "${args.join(" ")}".`, EXIT.usage);
  const findings: Finding[] = [];
  const add = (ok: Finding["ok"], text: string): void => {
    findings.push({ ok, text });
  };

  const major = Number(process.versions.node.split(".")[0]);
  add(major >= 24, `Node ${process.versions.node} at ${process.execPath}${major >= 24 ? "" : ": Pier needs 24 or later"}`);
  add(existsSync(build.cliEntry), `pier for Runs: ${build.cliEntry}`);
  const running = await runningDaemon(pierHome);
  add(running === undefined ? "warn" : true, running === undefined ? `No daemon runs on ${pierHome}` : `A daemon runs on ${pierHome}: process ${running}`);

  let serverUrl: string | undefined;
  try {
    ({ serverUrl } = await runnerLogin(env, pierHome, build));
    add(true, `Runner token for ${serverUrl}`);
  } catch (error) {
    add(false, error instanceof Error ? error.message : String(error));
  }
  if (serverUrl !== undefined) {
    try {
      await fetch(serverUrl, { signal: AbortSignal.timeout(10_000) });
      add(true, `${serverUrl} answers`);
    } catch (error) {
      add(false, `${serverUrl} does not answer: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // The service's PATH is the one that counts: it is the daemon's, and its agents'.
  let path = env.PATH ?? "";
  let pathOf = "this shell's PATH";
  const service = serviceOf();
  if (service !== undefined) {
    const installed = await readService(service);
    if (installed === undefined) {
      const unavailable = await service.unavailable();
      add("warn", unavailable ?? `No service: ${service.path} is not there. pier daemon install sets it up.`);
    } else {
      const servicePath = installed.environment.PATH;
      if (servicePath !== undefined) {
        path = servicePath;
        pathOf = "the service's PATH";
      }
      const state = await service.state();
      add(
        state?.running === true ? (installed.ours ? true : "warn") : false,
        `Service ${state === undefined ? "not loaded" : state.running ? "running" : "loaded, not running"}: ${installed.program.join(" ")}` +
          (installed.ours ? "" : " (not installed by pier daemon install)"),
      );
      if (installed.ours) {
        const current = await currentVersion(pierHome);
        add(current !== undefined && existsSync(currentEntry(pierHome)), `Current version: ${current ?? "none"}`);
        for (const caveat of await service.caveats()) add("warn", caveat);
      }
    }
  }
  const found = RUNTIME_COMMANDS.filter((name) => onPath(name, path));
  add(found.length > 0, found.length > 0 ? `Runtimes on ${pathOf}: ${found.join(", ")}` : `No runtime on ${pathOf}: none of ${RUNTIME_COMMANDS.join(", ")}`);
  // A Mac without its command line tools has only a stand-in git, which asks to install them and fails (T-712).
  const git = await gitVersion(path);
  add(
    git === undefined ? "warn" : true,
    git === undefined
      ? `git does not run on ${pathOf}: agents' memory and Task worktrees need it. On macOS: xcode-select --install`
      : `${git} on ${pathOf}`,
  );

  for (const { ok, text } of findings) print(`${ok === true ? "ok  " : ok === "warn" ? "warn" : "FAIL"}  ${text}`);
  return findings.some((finding) => finding.ok === false) ? EXIT.failed : EXIT.done;
}

/** What `git --version` says with this PATH, or undefined when it does not run. */
function gitVersion(path: string): Promise<string | undefined> {
  return new Promise((done) => {
    execFile("git", ["--version"], { env: { PATH: path }, timeout: 10_000 }, (error, stdout) => done(error === null ? stdout.trim() : undefined));
  });
}

function onPath(command: string, path: string): boolean {
  return path
    .split(delimiter)
    .filter((directory) => directory !== "")
    .some((directory) => existsSync(join(directory, command)));
}
