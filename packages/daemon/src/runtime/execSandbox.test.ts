import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { prepareRunDirectory, runEnvironment, writeRunAuthorization } from "../runs/runDirectory.ts";
import { EXEC_RUNTIMES, execProfile, execSandboxAvailable, execSandboxedCommand } from "./execSandbox.ts";
import { scriptedDriver } from "./testing.ts";

const run = promisify(execFile);
const onMac = describe.runIf(execSandboxAvailable());

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pier-exec-sandbox-")));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const sandbox = () => ({ own: [join(root, "it's work")], read: [join(root, "objects")], pierHome: join(root, "pier"), host: join(root, "host") });
const places = { closed: ["/Users/ada"], programs: ["/opt/node"] };
const profileOf = (kind: "claude" | "codex" | "grok"): string => execProfile(kind, { own: ["/work"], read: [] }, places).profile;

describe("the rules of a called model's sandbox", () => {
  it("name every path as a parameter, so that no name of a directory can add a rule", () => {
    const own = '/work") (subpath "/';
    const { profile, parameters } = execProfile("claude", { own: [own], read: ["/objects"] }, places);
    expect(parameters.filter((parameter) => !parameter.startsWith("OPEN_"))).toEqual([`OWN_0=${own}`, "CLOSED_0=/Users/ada", "READ_0=/objects", "READ_1=/opt/node"]);
    expect(profile).not.toContain("/work");
    expect(profile).toContain('(deny file-write*)(allow file-write* (subpath (param "OWN_0"))');
    // The later rule wins: first everything is closed, then the system opened, the homes closed again, and what is its own opened.
    expect(profile).toContain('(deny file-read-data file-read-xattr)(allow file-read-data file-read-xattr (literal "/") (subpath (param "OPEN_0"))');
    expect(profile.indexOf('(param "OPEN_0")')).toBeLessThan(profile.indexOf('(param "CLOSED_0")'));
    expect(profile.indexOf('(param "CLOSED_0")')).toBeLessThan(profile.lastIndexOf('(param "OWN_0")'));
  });

  it("open the system and installed programs, and no directory where anything else is kept", () => {
    const { parameters } = execProfile("claude", { own: ["/work"], read: [] }, places);
    const open = parameters.filter((parameter) => parameter.startsWith("OPEN_")).map((parameter) => parameter.slice(parameter.indexOf("=") + 1));
    expect(open).toContain("/usr/bin");
    const kept = ["/", "/Users", "/Volumes", "/System/Volumes/Data", "/Applications", "/opt", "/opt/other", "/usr/local", "/usr/local/var", "/opt/homebrew/etc", "/opt/homebrew/var", "/private/etc", "/private/tmp", "/private/var/db", "/private/var/folders", "/Library", "/Library/Application Support", "/Library/Caches", "/Library/Keychains"];
    expect(kept.filter((directory) => open.some((path) => `${directory}/`.startsWith(`${path}/`)))).toEqual([]);
  });

  it("close this computer's ports and its keychain to a runtime that may not see everything", () => {
    expect(profileOf("grok")).toContain('(deny network-outbound (remote ip "localhost:*"))');
    expect(profileOf("grok")).toContain("com.apple.SecurityServer");
    for (const trusted of ["claude", "codex"] as const) {
      expect(profileOf(trusted)).not.toContain("localhost");
      expect(profileOf(trusted)).toContain("(deny lsopen)");
    }
  });
});

describe("a runtime without the sandbox", () => {
  it("is not opened: one Pier has not run in it, or that is no program", async () => {
    await expect(execSandboxedCommand("pi", sandbox(), process.execPath)).rejects.toThrow(/Pier has not run pi with its tools in a sandbox|only on macOS/);
    await expect(scriptedDriver(() => {}).open({ cwd: root, env: {}, systemPrompt: "", execSandbox: sandbox() }, () => {})).rejects.toThrow("no program here that Pier can put in a sandbox");
  });
});

onMac("the command that puts a runtime in the sandbox", () => {
  it("is the owner's alone, keeps the runtime's arguments, and closes the owner's home and Pier's", async () => {
    await mkdir(join(root, "it's work"));
    await mkdir(join(root, "pier"));
    const command = await execSandboxedCommand("codex", sandbox(), process.execPath);
    expect((await stat(command)).mode & 0o777).toBe(0o700);
    const text = await readFile(command, "utf8");
    expect(text).toContain("exec /usr/bin/sandbox-exec -p ");
    expect(text).toContain(`${homedir()}'`);
    expect(text).toContain(`${join(root, "pier")}'`);
    expect(text).toContain(`OWN_0=${root}/it'\\''s work'`);
    expect(text).toMatch(/ "\$@"\n$/);
    // Of what is not there, the repository's objects here, there is nothing to allow.
    expect(text).not.toContain("objects");
    await run("/bin/sh", ["-n", command]);
  });
});

/**
 * Says whether the file can be read, then each `PIER_` variable in the environment of the process: what the system tells any
 * process of the same user (sysctl, `KERN_PROCARGS2`). In Perl, as macOS has it, since `ps` does not start inside.
 */
const LOOK = `my ($file, $pid) = @ARGV;
print open(my $f, "<", $file) ? "read" : "refused: $!", "\\n";
my ($mib, $size, $area) = (pack("i3", 1, 49, $pid), pack("Q", 1 << 20), "\\0" x (1 << 20));
syscall(202, $mib, 3, $area, $size, 0, 0) == 0 or die "$!";
print map { "$_\\n" } grep { /^PIER_/ } split /\\0/, substr($area, 0, unpack("Q", $size));`;

onMac("the key of a Run at work on the same computer", () => {
  it("is neither in a file a called model can read nor in the environment of the Run's processes (outside another sandbox)", async ({ skip }) => {
    if (!(await run("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]).then(() => true, () => false))) {
      skip("no sandbox starts here: this test runs inside another sandbox, as in a Run");
    }
    const pierHome = join(root, "pier");
    const runId = randomUUID();
    const key = `made-up-${randomUUID()}`;
    const directory = await prepareRunDirectory({ pierHome, runId, cliEntry: "/no/pier.js" });
    await writeRunAuthorization(directory, key);
    const environment = runEnvironment({ PATH: process.env.PATH }, { runId, directory, agentDir: root, proxyUrl: "http://127.0.0.1:9" });
    const atWork = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { env: environment, stdio: "ignore" });
    try {
      await once(atWork, "spawn");
      const look = ["-e", LOOK, join(directory, "authorization"), String(atWork.pid)];
      const seen = Object.entries(environment).filter(([name]) => name.startsWith("PIER_")).map(([name, value]) => `${name}=${value}`).toSorted();
      // Without a sandbox the file is there to be read: it is the sandbox that closes it.
      const outside = (await run("/usr/bin/perl", look)).stdout.trim().split("\n");
      expect([outside[0], outside.slice(1).toSorted()]).toEqual(["read", seen]);
      await Promise.all(
        EXEC_RUNTIMES.map(async (kind) => {
          const own = join(root, `own-${kind}`);
          await mkdir(own);
          const command = await execSandboxedCommand(kind, { own: [own], read: [], pierHome, host: join(root, `host-${kind}`) }, "/usr/bin/perl");
          // Its input stays open: what stands between OAR and Grok ends with it.
          const child = spawn(command, look, { cwd: own, env: { PATH: process.env.PATH, HOME: own, TMPDIR: own }, stdio: ["pipe", "pipe", "inherit"] });
          let out = "";
          child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
          await once(child, "close");
          const [file, ...inside] = out.trim().split("\n");
          // The environment is open to it, which no rule changes: so the key must not be there.
          expect([kind, file, inside.toSorted()]).toEqual([kind, "refused: Operation not permitted", seen]);
          expect(out).not.toContain(key);
        }),
      );
    } finally {
      atWork.kill("SIGKILL");
    }
  }, 60_000);
});

/** What Grok is told, and answers, with the adapter before a stand-in that echoes its input. */
async function through(...lines: string[]): Promise<{ readonly out: string; readonly code: number | null }> {
  const command = await readFile(await execSandboxedCommand("grok", sandbox(), process.execPath), "utf8");
  const adapter = join(root, "host", "no-terminal.mjs");
  expect(command).toContain(`exec '${process.execPath}' '${adapter}' /usr/bin/sandbox-exec -p `);
  const child = spawn(process.execPath, [adapter, "/bin/cat"], { stdio: ["pipe", "pipe", "ignore"] });
  let out = "";
  child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
  // In pieces that end where no line does.
  const text = lines.map((line) => `${line}\n`).join("");
  child.stdin.write(text.slice(0, 20));
  await new Promise((resolve) => setTimeout(resolve, 50));
  child.stdin.end(text.slice(20));
  return new Promise((resolve) => child.on("close", (code) => resolve({ out, code })));
}

onMac("what stands between OAR and Grok", () => {
  it("says that its client runs no terminals, and changes nothing else", async () => {
    const first = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: true }, terminal: true } } };
    const next = '{"jsonrpc":"2.0","id":2,"method":"session/new","params":{"terminal":true}}';
    const { out, code } = await through(JSON.stringify(first), next);
    const [told, rest] = out.trim().split("\n");
    expect(JSON.parse(told!)).toEqual({ ...first, params: { ...first.params, clientCapabilities: { fs: { readTextFile: true }, terminal: false } } });
    expect(rest).toBe(next);
    expect(code).toBe(0);
  });

  it("ends Grok when something else comes first, as it could then run commands outside", async () => {
    expect(await through('{"jsonrpc":"2.0","id":1,"method":"session/new","params":{}}')).toEqual({ out: "", code: 70 });
  });
});
