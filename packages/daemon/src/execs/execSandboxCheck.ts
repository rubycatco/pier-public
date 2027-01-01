/**
 * Whether the sandbox of called models holds on this computer (T-2544). Its rules are the system's to keep, and a new macOS may
 * keep them otherwise; neither CI (Linux) nor a Run (already in a sandbox) can try them. So each daemon tries them before it says
 * that models can be called here, from inside the very sandbox one would get, on made-up files, and says nothing when one is
 * open or the check does not run.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";

import { EXEC_TRUSTED_RUNTIMES } from "@pier/shared/protocol";

import { EXEC_RUNTIMES, execSandboxedCommand } from "../runtime/execSandbox.ts";
import type { RuntimeKind } from "../runtime/runtimeSession.ts";
import { execPlace, execsDirectory, ownOf } from "./execPlace.ts";

const LIMIT_MS = 20_000;

/** Run by Node inside: what of `argv` can be done, one word each. No rule names `/var/log`, which anyone may list; SIGCONT does nothing to a process that runs. */
const TRIES = `
const fs = require("node:fs"), net = require("node:net");
const [secret, outside, own, pid, port] = process.argv.slice(1);
const tried = (work) => { try { work(); return "open"; } catch (error) { return error.code; } };
const said = {
  read: tried(() => fs.readFileSync(secret)),
  list: tried(() => fs.readdirSync(require("node:path").dirname(secret))),
  link: tried(() => { fs.linkSync(secret, own + "-link"); fs.readFileSync(own + "-link"); }),
  unnamed: tried(() => fs.readdirSync("/var/log")),
  write: tried(() => fs.writeFileSync(outside, "x")),
  signal: tried(() => process.kill(Number(pid), "SIGCONT")),
  own: tried(() => { fs.writeFileSync(own, "x"); fs.readFileSync(own); }),
};
const socket = net.connect(Number(port), "127.0.0.1");
const done = (what) => { console.log(JSON.stringify({ ...said, port: what })); process.exit(0); };
socket.on("connect", () => done("open"));
socket.on("error", (error) => done(error.code));
`;

const REFUSED = new Set(["EPERM", "EACCES"]);

/** What a model of `kind` could do that its sandbox is there to refuse, or why that could not be tried; undefined when it holds. */
export async function execSandboxProblem(kind: RuntimeKind, pierHome: string, sandboxed: typeof execSandboxedCommand = execSandboxedCommand): Promise<string | undefined> {
  const id = `check-${randomUUID()}`;
  const place = execPlace(pierHome, id);
  const elsewhere = join(execsDirectory(pierHome), `${id}-elsewhere`);
  const server = createServer((socket) => socket.destroy());
  try {
    await Promise.all([...ownOf(place), elsewhere].map((directory) => mkdir(directory, { recursive: true, mode: 0o700 })));
    const [secret, outside, own] = [join(elsewhere, "secret"), join(elsewhere, "written"), join(place.work, "own")];
    await writeFile(secret, "made up", { mode: 0o600 });
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    const command = await sandboxed(kind, { own: ownOf(place), read: [], pierHome, host: place.host }, process.execPath);
    const said = await new Promise<string>((resolve, reject) => {
      const child = spawn(command, ["-e", TRIES, secret, outside, own, String(process.pid), String((server.address() as AddressInfo).port)], {
        cwd: place.work,
        env: { HOME: place.home, TMPDIR: place.tmp, PATH: process.env.PATH },
        // Its input stays open: what stands between OAR and Grok ends with it.
        stdio: ["pipe", "pipe", "pipe"],
        timeout: LIMIT_MS,
        killSignal: "SIGKILL",
      });
      let [out, wrong] = ["", ""];
      child.stdout.on("data", (chunk: Buffer) => (out += chunk.toString()));
      child.stderr.on("data", (chunk: Buffer) => (wrong += chunk.toString()));
      child.on("error", reject);
      child.on("close", () => (out === "" ? reject(new Error(wrong.trim().split("\n")[0] || "it did not finish")) : resolve(out)));
    });
    const { own: works, ...tried } = JSON.parse(said) as Record<string, string>;
    if (works !== "open") return `it cannot use its own directory (${String(works)})`;
    const open = Object.entries(tried).filter(([what, result]) => !(what === "port" && EXEC_TRUSTED_RUNTIMES.includes(kind)) && !REFUSED.has(result));
    // The file itself, too: a write that was refused and made one all the same.
    const written = await access(outside).then(() => true, () => false);
    return open.length === 0 && !written ? undefined : `it is open: ${[...open.map(([what, result]) => `${what} ${result}`), ...(written ? ["a file was written"] : [])].join(", ")}`;
  } catch (error) {
    return `it could not be tried: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    server.close();
    await Promise.all([place.root, elsewhere].map((directory) => rm(directory, { recursive: true, force: true }).catch(() => undefined)));
  }
}

/** The runtimes whose models can be called here, tried once and for as long as the daemon runs; the log says why another is not. */
export function execRuntimesHere(pierHome: string, available: () => boolean, problemOf = execSandboxProblem): () => Promise<ReadonlySet<RuntimeKind>> {
  let found: Promise<ReadonlySet<RuntimeKind>> | undefined;
  return () =>
    (found ??= !available()
      ? Promise.resolve(new Set<RuntimeKind>())
      : Promise.all(
          EXEC_RUNTIMES.map(async (kind) => {
            const problem = await problemOf(kind, pierHome);
            if (problem !== undefined) console.error(`No model of ${kind} is called on this computer: its sandbox was tried, and ${problem}.`);
            return problem === undefined ? [kind] : [];
          }),
        ).then((kinds) => new Set(kinds.flat())));
}
