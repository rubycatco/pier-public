import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { Build } from "./build.ts";
import { daemonCommand, type DaemonCommandOptions } from "./command.ts";
import { PLIST_MARK, plistProgram, renderPlist } from "./service/launchd.ts";
import type { ServiceManager } from "./service/serviceManager.ts";
import { readService } from "./service/services.ts";
import { environmentFileOf, parseEnvironmentFile, renderEnvironmentFile, renderUnit, unitProgram } from "./service/systemd.ts";
import { startMarkOf } from "./background/backgroundProcesses.ts";
import { claimHome, pidPath, runningDaemon } from "./service/pidFile.ts";
import { currentEntry, currentLink, currentVersion, keepVersion, keptVersions, pointCurrent } from "./service/versions.ts";

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pier-command-")));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

/** A package as `npm install --global` leaves it: its dependencies inside it. */
async function fakePackage(directory: string, version: string, dependencies: Record<string, string> = { ws: "^8.0.0" }): Promise<string> {
  await mkdir(join(directory, "dist"), { recursive: true });
  await writeFile(join(directory, "package.json"), JSON.stringify({ name: "@rubycatco/pier", version, dependencies }));
  await writeFile(join(directory, "dist", "pier.js"), `// ${version}\n`);
  await writeFile(join(directory, "dist", "daemon.js"), "");
  for (const name of Object.keys(dependencies)) {
    await mkdir(join(directory, "node_modules", name), { recursive: true });
    await writeFile(join(directory, "node_modules", name, "package.json"), JSON.stringify({ name }));
  }
  return directory;
}

const SAVED_RUNNER = JSON.stringify({ server_url: "https://pier.example", runner_name: "mac", runner_token: "t" });

const packagedBuild = (packageRoot: string, version = "0.1.0+aaaaaaaaaaaa"): Build => ({
  version,
  sha: "a".repeat(40),
  packaged: true,
  cliEntry: join(packageRoot, "dist", "pier.js"),
  processEntry: join(packageRoot, "dist", "run.js"),
  packageRoot,
});

function fakeLaunchd(plistPath: string, kind: ServiceManager["kind"] = "launchd", caveats: string[] = []): ServiceManager & { calls: string[]; plistPath: string } {
  const calls: string[] = [];
  return {
    calls,
    kind,
    label: kind === "launchd" ? "com.example.pier" : "pier-daemon.service",
    path: plistPath,
    plistPath,
    unavailable: async () => undefined,
    caveats: async () => caveats,
    bootstrap: async () => {
      calls.push("bootstrap");
    },
    bootout: async () => {
      calls.push("bootout");
    },
    state: async () => ({ running: true, pid: 42 }),
    lint: async () => {
      calls.push("lint");
    },
  };
}

async function runCommand(args: string[], env: NodeJS.ProcessEnv, options: DaemonCommandOptions): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await daemonCommand(args, env, { print: (line) => out.push(line), printError: (line) => err.push(line), ...options });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

describe("versions", () => {
  it("keeps a copy of the package and points current at it in one step", async () => {
    const pierHome = join(root, "home");
    const installed = await fakePackage(join(root, "global", "pier"), "0.1.0");
    const kept = await keepVersion({ pierHome, version: "0.1.0+aaaaaaaaaaaa", packageRoot: installed });
    expect(kept).toBe(join(pierHome, "runner", "versions", "0.1.0+aaaaaaaaaaaa"));
    expect(await readFile(join(kept, "dist", "pier.js"), "utf8")).toBe("// 0.1.0\n");
    await pointCurrent(pierHome, kept);
    expect(await readlink(currentLink(pierHome))).toBe(join("versions", "0.1.0+aaaaaaaaaaaa"));
    expect(await currentVersion(pierHome)).toBe("0.1.0+aaaaaaaaaaaa");

    // A second version: current moves, the first stays as it was.
    const next = await fakePackage(join(root, "global2", "pier"), "0.2.0");
    await pointCurrent(pierHome, await keepVersion({ pierHome, version: "0.2.0+bbbbbbbbbbbb", packageRoot: next }));
    expect(await currentVersion(pierHome)).toBe("0.2.0+bbbbbbbbbbbb");
    expect(await readFile(currentEntry(pierHome), "utf8")).toBe("// 0.2.0\n");
    expect(await readFile(join(kept, "dist", "pier.js"), "utf8")).toBe("// 0.1.0\n");
    expect(await keptVersions(pierHome)).toEqual(["0.1.0+aaaaaaaaaaaa", "0.2.0+bbbbbbbbbbbb"]);
  });

  it("keeps a version that is there as it is, and copies nothing when the package is that version already", async () => {
    const pierHome = join(root, "home");
    const installed = await fakePackage(join(root, "global", "pier"), "0.1.0");
    const kept = await keepVersion({ pierHome, version: "0.1.0+aaaaaaaaaaaa", packageRoot: installed });
    await writeFile(join(installed, "dist", "pier.js"), "// changed\n");
    expect(await keepVersion({ pierHome, version: "0.1.0+aaaaaaaaaaaa", packageRoot: installed })).toBe(kept);
    expect(await keepVersion({ pierHome, version: "0.1.0+aaaaaaaaaaaa", packageRoot: kept })).toBe(kept);
    expect(await readFile(join(kept, "dist", "pier.js"), "utf8")).toBe("// 0.1.0\n");
  });

  it("copies a build from uncommitted changes again, since another such build may have its version", async () => {
    const pierHome = join(root, "home");
    const installed = await fakePackage(join(root, "global", "pier"), "0.1.0");
    const kept = await keepVersion({ pierHome, version: "0.1.0+aaaaaaaaaaaa.dirty", packageRoot: installed });
    await writeFile(join(installed, "dist", "pier.js"), "// changed\n");
    expect(await keepVersion({ pierHome, version: "0.1.0+aaaaaaaaaaaa.dirty", packageRoot: installed })).toBe(kept);
    expect(await readFile(join(kept, "dist", "pier.js"), "utf8")).toBe("// changed\n");
  });

  it("refuses a package whose dependencies were installed beside it, and a version that is no directory name", async () => {
    const pierHome = join(root, "home");
    const installed = await fakePackage(join(root, "project", "node_modules", "pier"), "0.1.0");
    await rm(join(installed, "node_modules"), { recursive: true });
    await expect(keepVersion({ pierHome, version: "0.1.0+aaaaaaaaaaaa", packageRoot: installed })).rejects.toThrow(/does not hold ws/);
    await expect(keepVersion({ pierHome, version: "../../x", packageRoot: installed })).rejects.toThrow(/not a version/);
    await expect(stat(join(pierHome, "runner", "versions", "0.1.0+aaaaaaaaaaaa"))).rejects.toThrow();
  });
});

const recordOf = async (pid: number): Promise<string> => `${JSON.stringify({ pid, start_mark: await startMarkOf(pid) })}\n`;

describe("the daemon's pid file", () => {
  it("refuses a second daemon on one home", async () => {
    const pierHome = join(root, "home");
    await mkdir(pierHome);
    await writeFile(pidPath(pierHome), await recordOf(process.ppid));
    expect(await runningDaemon(pierHome)).toBe(process.ppid);
    await expect(claimHome(pierHome)).rejects.toThrow(`process ${process.ppid}`);
  });

  it("lets one of several daemons starting at the same moment have the home", async () => {
    const pierHome = join(root, "home");
    const script = join(root, "claim.ts");
    await writeFile(
      script,
      `import { claimHome } from ${JSON.stringify(new URL("./service/pidFile.ts", import.meta.url).pathname)};\n` +
        `const claimed = await claimHome(process.argv[2]).then(() => "claimed", () => "refused");\n` +
        // Each stays alive until all have tried, as a daemon would.
        `console.log(claimed);\nawait new Promise((done) => setTimeout(done, 1500));\n`,
    );
    const outcomes = await Promise.all(
      Array.from({ length: 4 }, () =>
        new Promise<string>((done) => {
          execFile(process.execPath, [script, pierHome], (_error, stdout) => done(stdout.trim()));
        }),
      ),
    );
    expect(outcomes.toSorted()).toEqual(["claimed", "refused", "refused", "refused"]);
  });

  it("takes over the record of a daemon that died, even when another process has its id now", async () => {
    const pierHome = join(root, "home");
    await mkdir(pierHome);
    // The parent process is alive, but did not start at the time recorded.
    await writeFile(pidPath(pierHome), `${JSON.stringify({ pid: process.ppid, start_mark: "Thu Jan  1 00:00:00 1970" })}\n`);
    expect(await runningDaemon(pierHome)).toBeUndefined();
    // No process has an id this large.
    await writeFile(pidPath(pierHome), `${JSON.stringify({ pid: 2147483646, start_mark: "Thu Jan  1 00:00:00 1970" })}\n`);
    expect(await runningDaemon(pierHome)).toBeUndefined();
    // A record from before it held a start time, or none readable.
    await writeFile(pidPath(pierHome), `${process.ppid}\n`);
    expect(await runningDaemon(pierHome)).toBeUndefined();

    await claimHome(pierHome);
    expect(await readFile(pidPath(pierHome), "utf8")).toBe(await recordOf(process.pid));
    expect(await runningDaemon(pierHome)).toBeUndefined();
  });
});

describe("the systemd unit", () => {
  it("quotes the command line, and takes %, $ and quotes literally", () => {
    const unit = renderUnit({
      node: "/opt/node 24%/bin/node",
      entry: '/home/a$b/"x"/.pier/runner/current/dist/pier.js',
      pierHome: "/home/a$b/.pier",
      environment: {},
      environmentFile: "/home/a$b/.config/systemd/user/pier-daemon.env",
      logFile: "/home/a$b/.pier/daemon.log",
    });
    expect(unit).toContain("# Written by pier daemon install.");
    expect(unit).toContain('ExecStart="/opt/node 24%%/bin/node" "/home/a$$b/\\"x\\"/.pier/runner/current/dist/pier.js" "daemon" "run"');
    expect(unitProgram(unit)).toEqual(["/opt/node 24%/bin/node", '/home/a$b/"x"/.pier/runner/current/dist/pier.js', "daemon", "run"]);
  });

  it("keeps variables as written, and refuses a line break", () => {
    const environment = { PATH: "/a b:/c", QUOTED: 'say "hi" \\ there', DOLLAR: "$HOME" };
    expect(parseEnvironmentFile(renderEnvironmentFile(environment))).toEqual(environment);
    expect(() => renderEnvironmentFile({ BAD: "a\nb" })).toThrow(/line break/);
  });
});

describe("the launchd plist", () => {
  it("runs the current version's CLI with the environment it is given, quoted", () => {
    const plist = renderPlist({
      label: "com.example.pier",
      node: "/opt/node <24>/bin/node",
      entry: "/Users/a&b/.pier/runner/current/dist/pier.js",
      pierHome: "/Users/a&b/.pier",
      environment: { PATH: "/usr/bin:/opt/node <24>/bin", PIER_HOME: "/Users/a&b/.pier" },
      logFile: "/Users/a&b/.pier/daemon.log",
    });
    expect(plist).toContain(PLIST_MARK);
    expect(plist).toContain("<key>PATH</key><string>/usr/bin:/opt/node &lt;24&gt;/bin</string>");
    expect(plistProgram(plist)).toEqual(["/opt/node <24>/bin/node", "/Users/a&b/.pier/runner/current/dist/pier.js", "daemon", "run"]);
  });
});

describe("pier daemon", () => {
  it("refuses what would stop its own daemon inside a Run, and allows what only looks", async () => {
    const options = { build: packagedBuild(root), platform: "darwin" as const, service: fakeLaunchd(join(root, "agent.plist")) };
    for (const command of ["run", "login", "install", "upgrade", "uninstall"]) {
      const result = await runCommand([command], { PIER_RUN_ID: "x", PIER_HOME: join(root, "home") }, options);
      expect(result.code, command).toBe(2);
      expect(result.err).toMatch(/Ask a person to run it in a terminal/);
    }
    const status = await runCommand(["status"], { PIER_RUN_ID: "x", PIER_HOME: join(root, "home") }, options);
    expect(status.code).toBe(0);
    expect(status.out).toMatch(/Current: +none/);
  });

  it("says what this version is, offline, for an upgrade to check before it changes anything", async () => {
    const result = await runCommand(["version", "--json"], { PIER_HOME: join(root, "home") }, { build: packagedBuild(root) });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.out)).toEqual({ version: "0.1.0+aaaaaaaaaaaa", sha: "a".repeat(40), protocols: [1] });
  });

  it("upgrades only where there is a service, with a runner token, and a wait it can keep to", async () => {
    const options = { build: packagedBuild(root), platform: "darwin" as const, service: fakeLaunchd(join(root, "agent.plist")) };
    expect((await runCommand(["upgrade"], { PIER_HOME: join(root, "home") }, { ...options, platform: "win32", service: null })).code).toBe(2);
    expect((await runCommand(["upgrade", "--wait", "0"], { PIER_HOME: join(root, "home") }, options)).code).toBe(2);
    // Variables for a service it would set up are checked before anything changes, as install checks them.
    expect((await runCommand(["upgrade", "1BAD"], { PIER_HOME: join(root, "home") }, options)).err).toMatch(/Not a variable name/);
    expect((await runCommand(["upgrade", "NOT_SET"], { PIER_HOME: join(root, "home") }, options)).err).toMatch(/NOT_SET is not exported/);
    expect((await runCommand(["upgrade", "--from", join(root, "nowhere.tgz")], { PIER_HOME: join(root, "home") }, options)).code).toBe(2);
    const loggedOut = await runCommand(["upgrade"], { PIER_HOME: join(root, "home") }, options);
    expect(loggedOut.code).toBe(1);
    expect(loggedOut.err).toMatch(/no runner token/);
  });

  it("installs from a checkout nowhere: that is the script's", async () => {
    const result = await runCommand(["install"], { PIER_HOME: join(root, "home") }, {
      build: { version: "0.0.0", sha: undefined, packaged: false, cliEntry: join(root, "pier.js"), processEntry: join(root, "run.js"), packageRoot: undefined },
      platform: "darwin",
      service: fakeLaunchd(join(root, "agent.plist")),
    });
    expect(result.code).toBe(2);
    expect(result.err).toMatch(/pier-daemon\.sh/);
  });

  it("install keeps the version, makes it current, and starts the service from current", async () => {
    const pierHome = join(root, "home");
    await mkdir(pierHome);
    await writeFile(join(pierHome, "runner.json"), SAVED_RUNNER);
    const installed = await fakePackage(join(root, "global", "pier"), "0.1.0");
    const launchd = fakeLaunchd(join(root, "LaunchAgents", "agent.plist"));
    const env = { PIER_HOME: pierHome, PATH: "/bin:/opt/node/bin", ANTHROPIC_API_KEY: "sk-test", SECRET: "not taken" };

    const result = await runCommand(["install", "ANTHROPIC_API_KEY"], env, { build: packagedBuild(installed), platform: "darwin", service: launchd });
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(launchd.calls).toEqual(["lint", "bootout", "bootstrap"]);
    expect(await currentVersion(pierHome)).toBe("0.1.0+aaaaaaaaaaaa");
    const plist = await readFile(launchd.plistPath, "utf8");
    expect(plistProgram(plist)).toEqual([process.execPath, join(pierHome, "runner", "current", "dist", "pier.js"), "daemon", "run"]);
    expect(plist).toContain("<key>ANTHROPIC_API_KEY</key><string>sk-test</string>");
    expect(plist).toContain(`<key>PIER_HOME</key><string>${pierHome}</string>`);
    expect(plist).not.toContain("SECRET");
    expect((await stat(launchd.plistPath)).mode & 0o777).toBe(0o600);
  });

  it("install again after a login leaves out the runner token the service was given before", async () => {
    const pierHome = join(root, "home");
    const installed = await fakePackage(join(root, "global", "pier"), "0.1.0");
    const service = fakeLaunchd(join(root, "agent.plist"));
    const options = { build: packagedBuild(installed), platform: "darwin" as const, service };
    const env = { PIER_HOME: pierHome, PATH: "/bin", PIER_URL: "https://pier.example" };
    expect((await runCommand(["install"], { ...env, PIER_RUNNER_TOKEN: "made-up" }, options)).code).toBe(0);
    expect((await readService(service))?.environment).toMatchObject({ PIER_RUNNER_TOKEN: "made-up" });

    await writeFile(join(pierHome, "runner.json"), SAVED_RUNNER);
    expect((await runCommand(["install"], env, options)).code).toBe(0);
    expect((await readService(service))?.environment).toEqual(env);
  });

  it.each(["launchd", "systemd"] as const)("install again, on %s, takes this shell's PATH and keeps the variables named before, unless named anew", async (kind) => {
    const pierHome = join(root, "home");
    await mkdir(pierHome);
    await writeFile(join(pierHome, "runner.json"), SAVED_RUNNER);
    const installed = await fakePackage(join(root, "global", "pier"), "0.1.0");
    const service = fakeLaunchd(join(root, kind === "launchd" ? "agent.plist" : "pier-daemon.service"), kind);
    const options = { build: packagedBuild(installed), platform: kind === "launchd" ? ("darwin" as const) : ("linux" as const), service };
    const first = { PIER_HOME: pierHome, PATH: "/bin", ANTHROPIC_API_KEY: "sk-first", PIER_IDLE_STOP_MINUTES: "30", PIER_URL: "https://pier.example" };
    const before = await runCommand(["install", "ANTHROPIC_API_KEY", "PIER_IDLE_STOP_MINUTES"], first, options);
    expect(before.code).toBe(0);
    expect(before.out).not.toContain("Kept");

    const again = await runCommand(["install"], { PIER_HOME: pierHome, PATH: "/bin:/opt/codex/bin", ANTHROPIC_API_KEY: "sk-unnamed" }, options);
    expect(again.code).toBe(0);
    // PIER_URL is install's own to take, from this shell: one that is gone is not kept.
    expect((await readService(service))?.environment).toEqual({
      PATH: "/bin:/opt/codex/bin",
      PIER_HOME: pierHome,
      ANTHROPIC_API_KEY: "sk-first",
      PIER_IDLE_STOP_MINUTES: "30",
    });
    expect(again.out).toContain("Kept the variables named before: ANTHROPIC_API_KEY, PIER_IDLE_STOP_MINUTES.");
    expect(again.out).not.toContain("sk-");

    const anew = await runCommand(["install", "ANTHROPIC_API_KEY"], { PIER_HOME: pierHome, PATH: "/bin", ANTHROPIC_API_KEY: "sk-second" }, options);
    expect((await readService(service))?.environment).toMatchObject({ ANTHROPIC_API_KEY: "sk-second", PIER_IDLE_STOP_MINUTES: "30" });
    expect(anew.out).toContain("Kept the variables named before: PIER_IDLE_STOP_MINUTES.");
  });

  it("install will not replace a service it did not write, such as a checkout's, unless told to", async () => {
    const pierHome = join(root, "home");
    await mkdir(pierHome);
    await writeFile(join(pierHome, "runner.json"), SAVED_RUNNER);
    const installed = await fakePackage(join(root, "global", "pier"), "0.1.0");
    const launchd = fakeLaunchd(join(root, "agent.plist"));
    await writeFile(
      launchd.plistPath,
      "<plist><dict><key>ProgramArguments</key><array><string>/bin/node</string><string>/src/pier/packages/daemon/src/main.ts</string></array>" +
        "<key>EnvironmentVariables</key><dict><key>ELSEWHERE</key><string>x</string></dict></dict></plist>",
    );
    const options = { build: packagedBuild(installed), platform: "darwin" as const, service: launchd };

    const refused = await runCommand(["install"], { PIER_HOME: pierHome }, options);
    expect(refused.code).toBe(1);
    expect(refused.err).toContain("runs: /bin/node /src/pier/packages/daemon/src/main.ts");
    expect(refused.err).toContain("--replace");
    expect(launchd.calls).toEqual([]);
    expect(await currentVersion(pierHome)).toBeUndefined();

    const replaced = await runCommand(["install", "--replace"], { PIER_HOME: pierHome }, options);
    expect(replaced.code).toBe(0);
    expect(launchd.calls).toEqual(["lint", "bootout", "bootstrap"]);
    // Nobody named that service's variables to install.
    expect((await readService(launchd))?.environment).not.toHaveProperty("ELSEWHERE");
  });

  it("install will not start a daemon beside one that runs on the same home otherwise", async () => {
    const pierHome = join(root, "home");
    await mkdir(pierHome);
    await writeFile(join(pierHome, "runner.json"), SAVED_RUNNER);
    // This test's parent process stands in for a daemon started by hand.
    await writeFile(join(pierHome, "daemon.pid"), await recordOf(process.ppid));
    const installed = await fakePackage(join(root, "global", "pier"), "0.1.0");
    const launchd = fakeLaunchd(join(root, "agent.plist"));

    const result = await runCommand(["install"], { PIER_HOME: pierHome }, { build: packagedBuild(installed), platform: "darwin", service: launchd });
    expect(result.code).toBe(1);
    expect(result.err).toContain(`process ${process.ppid}`);
    expect(launchd.calls).toEqual([]);
  });

  it("install checks the runner token and the names before it changes anything", async () => {
    const pierHome = join(root, "home");
    const installed = await fakePackage(join(root, "global", "pier"), "0.1.0");
    const launchd = fakeLaunchd(join(root, "agent.plist"));
    const options = { build: packagedBuild(installed), platform: "darwin" as const, service: launchd };

    expect((await runCommand(["install"], { PIER_HOME: pierHome }, options)).err).toMatch(/no runner token/);
    await mkdir(pierHome, { recursive: true });
    await writeFile(join(pierHome, "runner.json"), SAVED_RUNNER);
    // The service's daemon would refuse to start with a PIER_URL that is not the server logged in to.
    expect((await runCommand(["install"], { PIER_HOME: pierHome, PIER_URL: "https://other.example" }, options)).err).toMatch(
      /logged in to https:\/\/pier\.example, not PIER_URL https:\/\/other\.example/,
    );
    await rm(join(pierHome, "runner.json"));
    expect((await runCommand(["install"], { PIER_HOME: pierHome, PIER_RUNNER_TOKEN: "t" }, options)).err).toMatch(/Set PIER_URL/);
    const env = { PIER_HOME: pierHome, PIER_RUNNER_TOKEN: "t", PIER_URL: "https://pier.example" };
    expect((await runCommand(["install", "NOT_SET"], env, options)).err).toMatch(/NOT_SET is not exported/);
    expect((await runCommand(["install", "1BAD"], env, options)).err).toMatch(/Not a variable name/);
    expect(launchd.calls).toEqual([]);
    expect(await currentVersion(pierHome)).toBeUndefined();
  });

  it("install --no-service only keeps the version, on any platform", async () => {
    const pierHome = join(root, "home");
    const installed = await fakePackage(join(root, "global", "pier"), "0.1.0");
    const launchd = fakeLaunchd(join(root, "agent.plist"));
    const options = { build: packagedBuild(installed), platform: "win32" as const, service: null };

    expect((await runCommand(["install"], { PIER_HOME: pierHome }, options)).err).toMatch(/not on win32/);
    const result = await runCommand(["install", "--no-service"], { PIER_HOME: pierHome }, options);
    expect(result.code).toBe(0);
    expect(result.out).toContain(currentEntry(pierHome));
    expect(await currentVersion(pierHome)).toBe("0.1.0+aaaaaaaaaaaa");
    expect(launchd.calls).toEqual([]);
  });

  it("uninstall stops the service and removes its plist, and keeps the versions", async () => {
    const pierHome = join(root, "home");
    const installed = await fakePackage(join(root, "global", "pier"), "0.1.0");
    const launchd = fakeLaunchd(join(root, "agent.plist"));
    const options = { build: packagedBuild(installed), platform: "darwin" as const, service: launchd };
    await runCommand(["install", "--no-service"], { PIER_HOME: pierHome }, options);
    await writeFile(launchd.plistPath, `<!-- ${PLIST_MARK} -->`);

    const result = await runCommand(["uninstall"], { PIER_HOME: pierHome }, options);
    expect(result.code).toBe(0);
    expect(launchd.calls).toEqual(["bootout"]);
    await expect(stat(launchd.plistPath)).rejects.toThrow();
    expect(await currentVersion(pierHome)).toBe("0.1.0+aaaaaaaaaaaa");
  });

  it("install on Linux writes a systemd unit, its variables in a file of the owner's, and says when lingering is off", async () => {
    const pierHome = join(root, "home");
    await mkdir(pierHome);
    await writeFile(join(pierHome, "runner.json"), SAVED_RUNNER);
    const installed = await fakePackage(join(root, "global", "pier"), "0.1.0");
    const systemd = fakeLaunchd(join(root, "systemd", "user", "pier-daemon.service"), "systemd", ["Lingering is off for a"]);
    const env = { PIER_HOME: pierHome, PATH: "/bin:/opt/node/bin", ANTHROPIC_API_KEY: 'sk-"test"', SECRET: "not taken" };

    const result = await runCommand(["install", "ANTHROPIC_API_KEY"], env, { build: packagedBuild(installed), platform: "linux", service: systemd });
    expect(result.err).toBe("");
    expect(result.code).toBe(0);
    expect(result.out).toContain("Lingering is off for a");
    expect(systemd.calls).toEqual(["lint", "bootout", "bootstrap"]);
    const unit = await readFile(systemd.path, "utf8");
    expect(unitProgram(unit)).toEqual([process.execPath, join(pierHome, "runner", "current", "dist", "pier.js"), "daemon", "run"]);
    expect(unit).toContain(`EnvironmentFile=${environmentFileOf(systemd.path)}`);
    expect(unit).toContain("KillMode=process");
    expect(unit).not.toContain("sk-");
    const variables = await readFile(environmentFileOf(systemd.path), "utf8");
    expect(parseEnvironmentFile(variables)).toEqual({ PATH: "/bin:/opt/node/bin", PIER_HOME: pierHome, ANTHROPIC_API_KEY: 'sk-"test"' });
    expect((await stat(environmentFileOf(systemd.path))).mode & 0o777).toBe(0o600);

    const status = await runCommand(["status"], env, { build: packagedBuild(installed), platform: "linux", service: systemd });
    expect(status.out).toMatch(/Service: +pier-daemon\.service, running, pid 42/);

    const removed = await runCommand(["uninstall"], env, { build: packagedBuild(installed), platform: "linux", service: systemd });
    expect(removed.code).toBe(0);
    await expect(stat(systemd.path)).rejects.toThrow();
    await expect(stat(environmentFileOf(systemd.path))).rejects.toThrow();
  });

  it("install says why there can be no service, such as no systemd user session, before it changes anything", async () => {
    const pierHome = join(root, "home");
    await mkdir(pierHome);
    await writeFile(join(pierHome, "runner.json"), SAVED_RUNNER);
    const installed = await fakePackage(join(root, "global", "pier"), "0.1.0");
    const systemd = { ...fakeLaunchd(join(root, "pier-daemon.service"), "systemd"), unavailable: async () => "systemctl --user cannot reach it" };
    const result = await runCommand(["install"], { PIER_HOME: pierHome }, { build: packagedBuild(installed), platform: "linux", service: systemd });
    expect(result.code).toBe(1);
    expect(result.err).toContain("systemctl --user cannot reach it");
    expect(await currentVersion(pierHome)).toBeUndefined();
  });

  it("says which command it does not know, and prints its help", async () => {
    const options = { build: packagedBuild(root), platform: "darwin" as const, service: fakeLaunchd(join(root, "agent.plist")) };
    expect(await runCommand(["reboot"], {}, options)).toMatchObject({ code: 2, err: expect.stringContaining('"reboot" is not a daemon command') });
    expect(await runCommand(["--help"], {}, options)).toMatchObject({ code: 0, out: expect.stringContaining("Usage: pier daemon <command>") });
  });
});
