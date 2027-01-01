/**
 * Checks the npm package as a machine would get it: packs it, installs the tarball with npm
 * outside the repository, and runs what was installed. Build first (`pnpm build`).
 *
 *   node scripts/verify.ts [--tarball /path/to/downloaded.tgz] [--keep]
 *
 * The installed binaries run from a temporary directory with a fresh home. npm fetches the
 * public dependencies, and the pi CLI the daemon takes Pi's packages from. A loopback server
 * and a stand-in Claude CLI exercise the daemon and its side-question adapter without a paired
 * runner or a live model.
 */

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";

import { AGENT_RUNTIMES, type DaemonFrame } from "@pier/shared/protocol";

import { fakeServer } from "../../daemon/src/link/testing.ts";
import { readActiveRunIds } from "../../daemon/src/runs/activeRuns.ts";
import { endRunProcesses } from "../../daemon/src/runs/host/endRunProcesses.ts";
import { findRunProcesses } from "../../daemon/src/runs/processSweep.ts";
import { PI_PACKAGES_MINIMUM } from "../../daemon/src/runtime/piPackages.ts";

const packageDirectory = fileURLToPath(new URL("..", import.meta.url));
const dist = join(packageDirectory, "dist");
const { values: { keep, tarball: supplied } } = parseArgs({ options: { keep: { type: "boolean" }, tarball: { type: "string" } } });
const run = promisify(execFile);

let failures = 0;
function check(ok: boolean, what: string): void {
  console.log(`${ok ? "ok  " : "FAIL"}  ${what}`);
  if (!ok) failures += 1;
}

// No runner, model, GitHub or private registry credentials enter the installed program.
const scratch = await realpath(await mkdtemp(join(tmpdir(), "pier-package-")));
const home = join(scratch, "user");
const cleanEnv = (extra: Record<string, string>): NodeJS.ProcessEnv => ({
  HOME: home,
  PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(delimiter),
  NPM_CONFIG_USERCONFIG: join(home, ".npmrc"),
  NPM_CONFIG_GLOBALCONFIG: join(home, "global.npmrc"),
  ...extra,
});

const median = (values: number[]): number => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;

async function within<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((done) => (timer = setTimeout(() => done(undefined), timeoutMs)));
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

const manifest = JSON.parse(await readFile(join(packageDirectory, "package.json"), "utf8")) as {
  name: string;
  version: string;
  dependencies: Record<string, string>;
};
const dependencies = Object.keys(manifest.dependencies);
/** Imported by the Pi runtime alone, which the package does not bundle or install (tsdown.config.ts): the daemon takes them from pi's own npm installation. */
const leftOut = (specifier: string): boolean => specifier.startsWith("@earendil-works/") || specifier === "undici";

// --- The bundles ---

const files = (await readdir(dist)).toSorted();
// A method named import, such as `loader.import("…")` in the source of DeepSeek Harness's bridge (a string OAR hands
// to dsh, which loads its own packages with it), is no import of the bundle's.
const specifiers = (source: string): string[] =>
  [...source.matchAll(/(?:^|[\s;}])(?:import|export)\s[^;]*?\sfrom\s*"([^"]+)"|(?<![.\w$])import\s*\(\s*"([^"]+)"\s*\)|^import\s*"([^"]+)"/gm)].map(
    ([, from, dynamic, bare]) => from ?? dynamic ?? bare ?? "",
  );
check(files.includes("pier.js") && files.includes("daemon.js") && files.includes("THIRD_PARTY_LICENSES.md"), "dist/ holds pier.js, daemon.js and the licences of what is bundled");
const cliImports = specifiers(await readFile(join(dist, "pier.js"), "utf8"));
check(
  cliImports.every((specifier) => specifier.startsWith("node:")),
  `pier.js imports only Node's own modules (${cliImports.filter((specifier) => !specifier.startsWith("node:")).join(", ") || "none other"})`,
);
const outside: string[] = [];
for (const file of files.filter((name) => name.endsWith(".js") && name !== "pier.js")) {
  for (const specifier of specifiers(await readFile(join(dist, file), "utf8"))) {
    if (specifier.startsWith("node:")) continue;
    if (specifier.startsWith(".")) {
      if (!files.includes(posix.normalize(specifier))) outside.push(`${file}: ${specifier}`);
    } else if (!leftOut(specifier) && !dependencies.some((name) => specifier === name || specifier.startsWith(`${name}/`))) {
      outside.push(`${file}: ${specifier}`);
    }
  }
}
check(outside.length === 0, `the daemon's files import one another, Node's modules, what package.json lists and the Pi packages it leaves out, nothing else (${outside.join(", ") || "so"})`);

// --- Pack and install outside the repository ---

const servers: { close(): unknown }[] = [];
let child: ReturnType<typeof spawn> | undefined;
const pierHome = join(scratch, "home");
try {
  await mkdir(home);
  const filename = supplied ?? JSON.parse((await run("npm", ["pack", "--json", "--pack-destination", scratch], { cwd: packageDirectory })).stdout)[0].filename;
  const tarball = supplied === undefined ? join(scratch, filename) : resolve(filename);
  const shipped = (await run("tar", ["-tzf", tarball])).stdout.trim().split("\n").map((path) => path.replace(/^package\//, ""));
  check(
    shipped.every((path) => path === "package.json" || path.startsWith("dist/")) && shipped.length === files.length + 1,
    `the tarball holds package.json and dist/, ${shipped.length} files`,
  );

  const prefix = join(scratch, "prefix");
  await run("npm", ["install", "--global", "--prefix", prefix, "--no-audit", "--no-fund", tarball], { cwd: scratch, env: cleanEnv({}) });
  const installed = join(prefix, "lib", "node_modules", ...manifest.name.split("/"));
  const pier = join(prefix, "bin", "pier");
  const tree = await run("npm", ["ls", "--global", "--prefix", prefix, "--all", "--parseable"], { cwd: scratch, env: cleanEnv({}) });
  const dependenciesRoot = join(installed, "node_modules");
  const nodeModules = tree.stdout.trim().split("\n")
    .filter((path) => path !== installed && path !== join(prefix, "lib"))
    .map((path) => relative(dependenciesRoot, path));
  check(
    nodeModules.toSorted().join(",") === "diff,ws" && dependencies.toSorted().join(",") === "diff,ws",
    `npm install --global installs inside the package what it lists, and nothing more (${nodeModules.join(", ")})`,
  );

  const licenses = await readFile(join(installed, "dist", "THIRD_PARTY_LICENSES.md"), "utf8");
  const daemonDirectory = join(packageDirectory, "../daemon");
  const daemonDependencies: Record<string, string> = JSON.parse(await readFile(join(daemonDirectory, "package.json"), "utf8")).dependencies;
  for (const [name, range] of Object.entries(daemonDependencies)) {
    if (range.startsWith("workspace:") || dependencies.includes(name)) continue;
    const source = join(daemonDirectory, "node_modules", name);
    const { version } = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
    const section = licenses.split(`## ${name}@${version}\n`)[1]?.split("\n## ")[0] ?? "";
    const notices = (await readdir(source)).filter((file) => /^(licen[cs]e|notice|copying)([.-][\w.-]+)?$/i.test(file));
    check(notices.length > 0 && section.length > 0, `the installed package credits ${name}@${version}`);
    for (const file of notices) {
      check(section.includes((await readFile(join(source, file), "utf8")).trim()), `the bundle includes ${name}'s ${file}`);
    }
    const patch = `${name.replace("/", "__")}@${version}.patch`;
    const modified = await readFile(join(packageDirectory, "../../patches", patch), "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (modified !== undefined) check(section.includes(patch) && section.includes("**Modified.**"), `the bundled ${name} credits its local patch`);
  }
  const build = JSON.parse(await readFile(join(installed, "dist/build.json"), "utf8"));
  const sha = (await run("git", ["rev-parse", "HEAD"], { cwd: packageDirectory })).stdout.trim();
  check(build.gitSha === sha && build.version === manifest.version, "the installed package identifies the checkout's version and full commit");

  const help = await run(pier, ["--help"], { cwd: scratch, env: cleanEnv({}) });
  check(help.stdout.includes("daemon <command>"), "pier --help runs, and names pier daemon");
  const daemonHelp = await run(pier, ["daemon", "--help"], { cwd: scratch, env: cleanEnv({}) });
  check(daemonHelp.stdout.startsWith("Usage: pier daemon <command>"), "pier daemon --help loads daemon.js");

  // --- The version directory ---

  const kept = await run(pier, ["daemon", "install", "--no-service"], { cwd: scratch, env: cleanEnv({ PIER_HOME: pierHome }) });
  const version = /^Version (\S+) is current/m.exec(kept.stdout)?.[1] ?? "";
  check(version === `${build.version}+${sha.slice(0, 12)}${build.dirty ? ".dirty" : ""}`, `install --no-service keeps version ${version}, stamped with its commit`);
  const versionDirectory = join(pierHome, "runner", "versions", version);
  const versionCli = join(versionDirectory, "dist", "pier.js");
  const current = join(pierHome, "runner", "current", "dist", "pier.js");
  const doctor = await run(process.execPath, [current, "daemon", "doctor"], { cwd: scratch, env: cleanEnv({ PIER_HOME: pierHome }) }).catch(
    (error: { stdout: string }) => error,
  );
  check(/pier for Runs: (\S+)/.exec(doctor.stdout)?.[1] === versionCli, "started through current, the daemon has its Runs call its own version's CLI");

  // --- The daemon runs its runtimes, and prepares a Run, from the version directory ---

  // The oldest pi the daemon takes Pi's packages from, installed as its owner would.
  const pi = join(scratch, "pi");
  await run("npm", ["install", "--global", "--prefix", pi, "--no-audit", "--no-fund", `@earendil-works/pi-coding-agent@${PI_PACKAGES_MINIMUM}`], { cwd: scratch, env: cleanEnv({}) });

  const server = await fakeServer();
  servers.push(server);
  const claude = join(scratch, "claude");
  await cp(new URL("./fixtures/claude.cjs", import.meta.url), claude);
  const daemon = spawn(process.execPath, [current, "daemon", "run"], {
    cwd: scratch,
    env: cleanEnv({ PIER_HOME: pierHome, PIER_URL: server.url, PIER_RUNNER_TOKEN: "verify", OAR_CLAUDE_BIN: claude, PATH: [join(pi, "bin"), cleanEnv({}).PATH].join(delimiter) }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  child = daemon;
  let daemonOutput = "";
  daemon.stdout.on("data", (chunk: Buffer) => (daemonOutput += chunk.toString()));
  daemon.stderr.on("data", (chunk: Buffer) => (daemonOutput += chunk.toString()));
  const sent = (type: DaemonFrame["type"]) => server.frames().find((frame) => frame.type === type);

  await within(server.until(() => sent("runner:ready") !== undefined), 15_000);
  check(sent("runner:ready") !== undefined, `pier daemon run connects${sent("runner:ready") === undefined ? `: ${daemonOutput.trim()}` : ""}`);
  const ready = sent("runner:ready");
  check(ready?.type === "runner:ready" && ready.runner_version === version, `and reports version ${ready?.type === "runner:ready" ? ready.runner_version : "nothing"}`);

  server.send({ type: "runner:welcome", live_run_ids: [] });
  await within(server.until(() => sent("runner:models") !== undefined), 90_000);
  const models = sent("runner:models");
  const statuses = models?.type === "runner:models" ? Object.entries(models.runtimes).map(([kind, catalog]) => `${kind} ${catalog.status}`) : [];
  const broken = models?.type === "runner:models" ? Object.entries(models.runtimes).filter(([, catalog]) => catalog.status !== "ok" && /Cannot find|ERR_MODULE|is not a function|undefined/.test(JSON.stringify(catalog))) : [];
  check(models !== undefined && broken.length === 0, `the bundled runtimes load and list their models: ${statuses.join(", ") || "no answer"}${broken.length > 0 ? ` (${JSON.stringify(broken)})` : ""}`);
  // A runtime the daemon leaves out of its answer would pass the check above unseen.
  const missing = models?.type === "runner:models" ? AGENT_RUNTIMES.filter((kind) => !Object.hasOwn(models.runtimes, kind)) : [...AGENT_RUNTIMES];
  check(missing.length === 0, `and every runtime a server may ask for answers: ${missing.length === 0 ? AGENT_RUNTIMES.join(", ") : `${missing.join(", ")} missing`}`);
  const piCatalog = models?.type === "runner:models" ? models.runtimes.pi : undefined;
  check(
    piCatalog?.status === "unavailable" && piCatalog.reason.includes("/login"),
    `with pi ${PI_PACKAGES_MINIMUM} from npm on its PATH, the daemon loads Pi's packages from it and asks pi, signed in nowhere, for its models: ${JSON.stringify(piCatalog)}`,
  );

  const runId = randomUUID();
  server.send({ type: "run:start", run_id: runId, agent_handle: "verify", runtime: "claude", resume: "56f53859-2390-46ad-abe1-c7db97072b91" });
  const wrapper = join(pierHome, "runs", runId, "bin", "pier");
  // The first Run heartbeat acknowledges registration of the resumed conversation.
  const registered = () => server.frames().some((frame) => frame.type === "run:event" && frame.run_id === runId);
  await within(server.until(registered), 45_000);
  if (!registered()) throw new Error(`The daemon did not report its Run: ${daemonOutput}`);
  const wrapperText = await readFile(wrapper, "utf8");
  check(wrapperText.includes(`'${versionCli}' "$@"`) && !wrapperText.includes("/current/"), `a Run's pier runs ${versionCli}`);

  server.send({ type: "run:side_question", run_id: runId, request_id: "fixture", question: "How is CI?" });
  await within(server.until(() => sent("run:side_answer") !== undefined), 20_000);
  const answer = sent("run:side_answer");
  check(answer?.type === "run:side_answer" && answer.request_id === "fixture" && answer.outcome === "answered" && answer.answer === "CI is running."
    && answer.usage?.input_new === 2 && answer.usage.cache_read === 300 && answer.usage.cache_write === 100 && answer.usage.output === 7,
    `the bundled Claude side question overrides verbose settings and reports its answer and usage (${JSON.stringify(answer)})`);

  // The next version becomes current; the running daemon, and its Run, keep theirs.
  const nextVersion = `${version}.next`;
  const nextDirectory = join(pierHome, "runner", "versions", nextVersion);
  await cp(versionDirectory, nextDirectory, { recursive: true, verbatimSymlinks: true });
  await symlink(join("versions", nextVersion), join(pierHome, "runner", "current.tmp"));
  await rename(join(pierHome, "runner", "current.tmp"), join(pierHome, "runner", "current"));
  const after = await run(process.execPath, [current, "daemon", "doctor"], { cwd: scratch, env: cleanEnv({ PIER_HOME: pierHome }) }).catch(
    (error: { stdout: string }) => error,
  );
  check(
    /pier for Runs: (\S+)/.exec(after.stdout)?.[1] === join(nextDirectory, "dist", "pier.js") && (await readFile(wrapper, "utf8")) === wrapperText,
    "after current moves on, a new start takes the next version, and the Run's pier stays with its own",
  );

  // That pier reaches a Run's proxy with the key the daemon wrote for the Run, which only this user can read.
  const runDirectory = join(pierHome, "runs", runId);
  const key = join(runDirectory, "authorization");
  const signIn = /^Authorization: (Bearer pier_run_\S+)\n$/.exec(await readFile(key, "utf8"))?.[1];
  check(signIn !== undefined && ((await stat(key)).mode & 0o777) === 0o600, "the Run's key is in its directory, for this user alone");
  const requests: IncomingMessage[] = [];
  const proxy = createServer((request, response) => {
    requests.push(request);
    response.writeHead(200, { "content-type": "application/json" }).end(request.url?.startsWith("/api/inbox") ? '{"entries":[]}' : '{"tasks":[]}');
  });
  servers.push(proxy);
  await new Promise<void>((done) => proxy.listen(0, "127.0.0.1", done));
  const runEnv = cleanEnv({ PIER_PROXY_URL: `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`, PIER_STATE_DIR: runDirectory, PIER_RUN_ID: runId });
  const inbox = await run(wrapper, ["inbox"], { cwd: scratch, env: runEnv });
  check(
    // In a Run, an agent's: only what is unread where it owes a response (T-1262).
    inbox.stdout.startsWith("No unread conversation waits on you.") &&
      requests[0]?.url === "/api/inbox" &&
      requests[0].headers.authorization === signIn,
    "in the Run, pier inbox goes to the proxy with the Run's key",
  );

  // The Run ends before the daemon does: a daemon that goes leaves its Runs running for the next one.
  server.send({ type: "run:stop", run_id: runId, reason: "ended" });
  const stopped = () => server.frames().some((frame) => frame.type === "run:stopped" && frame.run_id === runId);
  await within(server.until(stopped), 30_000);
  const left = async (): Promise<string[]> => [
    ...((await readActiveRunIds(pierHome)).includes(runId) ? ["its entry in active-runs.json"] : []),
    ...(await findRunProcesses(runId)).map((pid) => `process ${pid}`),
  ];
  let remaining = await left();
  for (const until = Date.now() + 15_000; remaining.length > 0 && Date.now() < until; remaining = await left()) await sleep(100);
  check(stopped() && remaining.length === 0, `the Run stops when told to, and leaves nothing (${stopped() ? "" : "not reported stopped; "}${remaining.join(", ") || "so"})`);
  daemon.kill("SIGTERM");
  const exitCode = await within(new Promise<number | null>((done) => daemon.on("exit", done)), 30_000);
  check(exitCode === 0, `the daemon stops on SIGTERM (exit ${exitCode})`);

  // --- Start-up cost, against the checkout's CLI ---

  const checkoutCli = join(packageDirectory, "..", "cli", "dist", "pier.js");
  const times = { checkout: [] as number[], installed: [] as number[] };
  // The Run's directory went with it.
  const timedEnv = { ...runEnv, PIER_STATE_DIR: join(scratch, "timed-run") };
  await mkdir(timedEnv.PIER_STATE_DIR);
  await writeFile(join(timedEnv.PIER_STATE_DIR, "authorization"), "Authorization: Bearer run-token\n", { mode: 0o600 });
  for (let round = 0; round < 15; round += 1) {
    for (const [which, entry] of [
      ["checkout", checkoutCli],
      ["installed", versionCli],
    ] as const) {
      const start = performance.now();
      await run(process.execPath, [entry, "inbox"], { cwd: scratch, env: timedEnv });
      times[which].push(performance.now() - start);
    }
  }
  const [checkoutMs, installedMs] = [median(times.checkout), median(times.installed)];
  check(installedMs <= checkoutMs * 1.2 + 5, `pier inbox starts in ${installedMs.toFixed(0)} ms installed, ${checkoutMs.toFixed(0)} ms from the checkout (medians of 15)`);

  if (keep) console.log(`Kept ${scratch}`);
} finally {
  if (child && child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  // Before its records go with the directory: a Run's process outlives its daemon.
  const ended = await endRunProcesses(pierHome);
  if (ended > 0) console.log(`Ended ${ended} Run process${ended === 1 ? "" : "es"} this check left running.\n${await readFile(join(pierHome, "daemon.log"), "utf8").catch(() => "")}`);
  for (const server of servers) await server.close();
  if (!keep) await rm(scratch, { recursive: true, force: true });
}

process.exitCode = failures === 0 ? 0 : 1;
