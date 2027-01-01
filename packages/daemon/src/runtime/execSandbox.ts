/**
 * The sandbox of a model called with `pier exec` (T-2544): it reads the code it is to look at, its own directory, and the
 * system's and installed programs, and writes nothing but that directory. Unlike a Run's sandbox (signalSandbox.ts), which guards against slips, this one keeps
 * things from a model: other repositories, other agents' worktrees and memory, Pier's own keys and the owner's.
 *
 * macOS only, with `sandbox-exec`: elsewhere no model can be called. A later rule wins over an earlier one, and an `allow`
 * over a `deny` only where both name the same operations. Each rule was tried from inside with made-up secrets, against a
 * control without it (D-385 §7.2). Those that are not about files:
 *
 * - `open` starts a program outside the sandbox, and so does whoever can talk to Docker's socket.
 * - Another process's environment and arguments can be read whatever the profile says: the system asks no rule for it. So the
 *   runner's token is in none the daemon starts (git reads it from a file: memory/memorySignIn.ts), nor is the key of a Run
 *   (`pier` reads it from a file: runs/runDirectory.ts), and no model is called when the daemon itself was given its token that
 *   way (`DaemonOptions.tokenFromEnvironment`).
 * - A runtime that may not see everything the owner's agents see (`EXEC_TRUSTED_RUNTIMES`) reaches no port of this computer:
 *   neither the proxies of the Runs, which take only a Run's key, nor local databases and pages.
 *
 * Names of files can be seen everywhere, and the network beyond this computer is open.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import { EXEC_TRUSTED_RUNTIMES } from "@pier/shared/protocol";

import type { RuntimeKind } from "./runtimeSession.ts";
import { signalSandboxAvailable } from "./signalSandbox.ts";

/** The runtimes that have been run in this sandbox with their tools. */
export const EXEC_RUNTIMES: readonly RuntimeKind[] = ["claude", "codex", "grok"];

/** Whether models can be called on this computer. */
export const execSandboxAvailable = (): boolean => signalSandboxAvailable();

/** Where one of them works, by real paths. */
export interface ExecSandbox {
  /** What it may read and write: its working directory, its home and its temporary directory. */
  readonly own: readonly string[];
  /** What it may read besides: the repository's objects, its runtime's sign-in. */
  readonly read: readonly string[];
  /** The daemon's state directory, closed wherever it is. */
  readonly pierHome: string;
  /** Where the command that starts it is written: neither read nor written from inside. */
  readonly host: string;
}

/** Where Homebrew keeps programs. What they keep themselves is in `etc` and `var`, of which only the certificates are open. */
const BREW = ["bin", "sbin", "lib", "libexec", "opt", "share", "include", "Cellar", "Caskroom", "Frameworks", "etc/ca-certificates", "etc/openssl@3", "etc/openssl@4"] as const;

/**
 * All that can be read besides what a call is given: the system and installed programs. Everything else is closed, wherever it is.
 * `/System/Volumes` is not the system's alone: it shows the owner's disk again.
 */
const OPEN = [
  ...["Applications", "Cryptexes", "Developer", "DriverKit", "Library", "iOSSupport", "Volumes/Preboot/Cryptexes"].map((name) => `/System/${name}`),
  ...["bin", "sbin", "lib", "libexec", "share", "standalone"].map((name) => `/usr/${name}`),
  "/bin",
  "/sbin",
  "/dev",
  ...["Apple", "Developer", "Frameworks", "Java", "Perl", "Ruby"].map((name) => `/Library/${name}`),
  ...["/opt/homebrew", "/usr/local"].flatMap((prefix) => BREW.map((name) => `${prefix}/${name}`)),
  // How shells start, names and certificates are looked up, and what time it is here.
  ...["ssl", "hosts", "passwd", "group", "services", "protocols", "shells", "paths", "paths.d", "manpaths", "manpaths.d", "profile", "bashrc", "zshenv", "zprofile", "zshrc"].map((name) => `/private/etc/${name}`),
  ...["run/resolv.conf", "select", "db/timezone", "db/dyld", "db/xcode_select_link"].map((name) => `/private/var/${name}`),
] as const;

/** Where version managers keep the programs they installed, under the owner's home: programs, and nothing of anyone's. */
const TOOLS = [".local/share/mise/installs", ".nvm/versions", ".asdf/installs", ".volta/tools", ".fnm/node-versions", ".local/share/claude/versions"] as const;

const DOORS = [
  "(deny lsopen)(deny job-creation)(deny appleevent-send)",
  '(deny network-outbound (remote unix-socket))(allow network-outbound (literal "/private/var/run/mDNSResponder"))',
];

const UNTRUSTED = [
  '(deny network-outbound (remote ip "localhost:*"))',
  '(deny mach-lookup (global-name "com.apple.SecurityServer") (global-name "com.apple.securityd.xpc"))',
];

/** The profile of `kind`, with the paths it is given as parameters (`-D`). `closed`: the owner's home and Pier's, even inside what is open; `programs`: what it runs, wherever it is. */
export function execProfile(kind: RuntimeKind, sandbox: Pick<ExecSandbox, "own" | "read">, places: { readonly closed: readonly string[]; readonly programs: readonly string[] }): { readonly profile: string; readonly parameters: readonly string[] } {
  const parameters: string[] = [];
  const named = (name: string, paths: readonly string[]): string =>
    paths
      .map((path, index) => {
        parameters.push(`${name}_${String(index)}=${path}`);
        return `(subpath (param "${name}_${String(index)}"))`;
      })
      .join(" ");
  const own = named("OWN", sandbox.own);
  const profile = [
    "(version 1)(allow default)(deny signal)(allow signal (target same-sandbox))",
    `(deny file-write*)(allow file-write* ${own} (literal "/dev/null") (literal "/dev/tty") (literal "/dev/dtracehelper"))`,
    `(deny file-read-data file-read-xattr)(allow file-read-data file-read-xattr (literal "/") ${named("OPEN", OPEN)})`,
    `(deny file-read-data file-read-xattr ${named("CLOSED", places.closed)})`,
    `(allow file-read-data file-read-xattr ${own} ${named("READ", [...sandbox.read, ...places.programs])})`,
    ...DOORS,
    `(allow network-outbound ${sandbox.own.map((_, index) => `(remote unix-socket (subpath (param "OWN_${String(index)}")))`).join(" ")})`,
    ...(EXEC_TRUSTED_RUNTIMES.includes(kind) ? [] : UNTRUSTED),
  ].join("");
  return { profile, parameters };
}

const real = async (path: string): Promise<string | undefined> => (existsSync(path) ? realpath(path).catch(() => undefined) : undefined);

/** Where this very Node is installed, when that is somewhere closed: `<prefix>/bin/node` in a directory that holds nothing else. */
async function nodeInstallation(): Promise<string | undefined> {
  const node = await realpath(process.execPath);
  const prefix = dirname(dirname(node));
  return existsSync(join(prefix, "include", "node", "node.h")) ? prefix : node;
}

/**
 * Between OAR and Grok: tells Grok that its client runs no terminals. OAR always says that it does, and would then start each
 * shell command of Grok's itself, outside whatever sandbox Grok is in; told so, Grok starts them, inside.
 */
const NO_TERMINAL = `import { spawn } from "node:child_process";
const [command, ...args] = process.argv.slice(2);
const child = spawn(command, args, { stdio: ["pipe", "inherit", "inherit"] });
let head = Buffer.alloc(0);
const first = (chunk) => {
  head = Buffer.concat([head, chunk]);
  const end = head.indexOf(10);
  if (end === -1) return;
  process.stdin.off("data", first);
  const message = JSON.parse(head.subarray(0, end).toString("utf8"));
  if (message.method !== "initialize") {
    console.error("Its first message was not initialize: it is not started.");
    child.kill("SIGKILL");
    process.exit(70);
  }
  message.params.clientCapabilities = { ...message.params.clientCapabilities, terminal: false };
  child.stdin.write(JSON.stringify(message) + "\\n");
  child.stdin.write(head.subarray(end + 1));
  process.stdin.pipe(child.stdin);
};
process.stdin.on("data", first);
process.stdin.on("end", () => child.stdin.end());
child.stdin.on("error", () => {});
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => child.kill(signal));
child.on("error", (error) => {
  console.error(String(error));
  process.exit(71);
});
child.on("exit", (code, signal) => process.exit(code ?? (signal === null ? 1 : 128)));
`;

/** `text` as one word for `sh`. */
const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** Those that are there, each once, as the system knows them. */
const paths = async (all: readonly string[]): Promise<string[]> => [...new Set((await Promise.all(all.map(real))).filter((path) => path !== undefined))];

/** Where Apple's `git` and other tools remember where they are, and nothing else: each call would warn that it cannot. */
const toolCache = async (): Promise<string> => join((await promisify(execFile)("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"])).stdout.trim(), "xcrun_db");

/** Apple's compilers and `git`: of an Xcode, wherever it is, all of the app. */
const developerTools = async (): Promise<string> => {
  const path = (await promisify(execFile)("/usr/bin/xcode-select", ["-p"]).catch(() => ({ stdout: "" }))).stdout.trim();
  return path.endsWith(".app/Contents/Developer") ? dirname(path) : path;
};

/** Writes the command that runs `command` with its arguments in the sandbox, and returns its path. It fails rather than leave the sandbox out. */
export async function execSandboxedCommand(kind: RuntimeKind, sandbox: ExecSandbox, command: string): Promise<string> {
  if (!execSandboxAvailable()) throw new Error("A model is called only on macOS, where Pier can put it in a sandbox.");
  if (!EXEC_RUNTIMES.includes(kind)) throw new Error(`Pier has not run ${kind} with its tools in a sandbox, so it is not called.`);
  await mkdir(sandbox.host, { recursive: true, mode: 0o700 });
  const home = homedir();
  const program = await realpath(command);
  const { profile, parameters } = execProfile(
    kind,
    { own: await paths(sandbox.own), read: await paths(sandbox.read) },
    {
      closed: await paths([home, sandbox.pierHome]),
      programs: await paths([...TOOLS.map((path) => join(home, path)), (await nodeInstallation()) ?? "", await toolCache(), await developerTools(), program]),
    },
  );
  const defined = parameters.map((parameter) => `-D ${quoted(parameter)} `).join("");
  let before = "";
  if (kind === "grok") {
    const adapter = join(sandbox.host, "no-terminal.mjs");
    await writeFile(adapter, NO_TERMINAL, { mode: 0o600 });
    before = `${quoted(process.execPath)} ${quoted(adapter)} `;
  }
  const path = join(sandbox.host, `sandboxed-${kind}`);
  await writeFile(path, `#!/bin/sh\nexec ${before}/usr/bin/sandbox-exec -p ${quoted(profile)} ${defined}${quoted(program)} "$@"\n`, { mode: 0o700 });
  return path;
}
