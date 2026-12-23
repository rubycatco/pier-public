/**
 * Whether the sandbox Runs here are put in still holds (T-1604). Its tests need a sandbox of their own, which neither
 * CI (Linux) nor a Run (already in one) can start: both skip them and stay green. So each daemon tries it once as it
 * starts, on the machine itself: from inside the very sandbox a Run would get, it signals a process of its own outside
 * and creates a file in each main checkout Runs may not change. The sandbox refuses both, and nothing is written; what
 * it lets through is taken away again at once.
 *
 * It only tells, in the daemon's log and as `sandbox_open` in `pier debug report`: no Run is stopped or refused.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { keptRepositories, sandboxedCommand, signalSandboxAvailable } from "./signalSandbox.ts";

export interface SandboxCheck {
  /** What a Run could do that its sandbox is there to refuse. Told even when the rest could not be tried. */
  readonly open: readonly string[];
  /** The main checkouts tried. */
  readonly checkouts: number;
  /** Why not everything could be tried. */
  readonly incomplete?: string;
}

/** The process signalled ends itself after this, whatever happens to the daemon. */
const TARGET_LIVES_MS = 60_000;

const LIMIT_MS = 20_000;

/** Prints a line for each thing tried: `$1` is the process to signal, the rest the files to create. SIGCONT does nothing to a process that runs. */
const TRIES = `
echo started
if kill -CONT "$1" 2>/dev/null; then echo signal open; else echo signal refused; fi
shift
for file do
  if (: > "$file") 2>/dev/null; then echo file open; elif [ -d "\${file%/*}" ]; then echo file refused; else echo file gone; fi
done
echo finished`;

const closed = (child: ChildProcess): Promise<void> => new Promise((resolve) => child.once("close", () => resolve()));

export async function checkSandbox(options: {
  readonly pierHome: string;
  readonly signal?: AbortSignal;
  /** Tests give a sandbox that lets something through, or does not start. */
  readonly sandboxed?: typeof sandboxedCommand;
}): Promise<SandboxCheck> {
  // The rules are made from the list the files are, so that a worktree made meanwhile is no gap.
  const repositories = await keptRepositories(options.pierHome);
  const checkouts = repositories.flatMap(({ checkout }) => (checkout === undefined ? [] : [checkout]));
  const files = checkouts.map((checkout) => join(checkout, `.pier-sandbox-check-${randomUUID()}`));
  const directory = await mkdtemp(join(tmpdir(), "pier-sandbox-check-"));
  const target = spawn(process.execPath, ["-e", `setTimeout(() => {}, ${String(TARGET_LIVES_MS)})`], { stdio: "ignore" });
  const targetClosed = closed(target);
  target.on("error", () => {});
  try {
    const command = await (options.sandboxed ?? sandboxedCommand)({ directory, pierHome: options.pierHome, repositories }, "claude", "/bin/sh");
    if (target.pid === undefined) return { open: [], checkouts: 0, incomplete: "no process to signal could be started" };
    const limit = AbortSignal.timeout(LIMIT_MS);
    const tries = spawn(command, ["-c", TRIES, "sh", String(target.pid), ...files], {
      stdio: ["ignore", "pipe", "pipe"],
      killSignal: "SIGKILL",
      signal: options.signal === undefined ? limit : AbortSignal.any([options.signal, limit]),
    });
    let said = "";
    let complaint = "";
    tries.stdout.on("data", (chunk: Buffer) => (said += chunk.toString()));
    tries.stderr.on("data", (chunk: Buffer) => (complaint += chunk.toString()));
    tries.on("error", (error) => (complaint ||= error.message));
    await closed(tries);

    const lines = said.split("\n");
    const signalled = lines.find((line) => line.startsWith("signal "));
    const written = lines.filter((line) => line.startsWith("file "));
    const gone = written.filter((line) => line === "file gone").length;
    const missed = [
      ...(lines.includes("finished") ? [] : [complaint.trim() || "it ended early"]),
      ...(signalled === "signal refused" && (target.exitCode !== null || target.signalCode !== null) ? ["the process to signal had ended"] : []),
      ...(gone === 0 ? [] : [`${String(gone)} main checkout${gone === 1 ? " was" : "s were"} gone`]),
    ];
    return {
      open: [
        ...(signalled === "signal open" ? ["signal processes outside it"] : []),
        ...written.flatMap((line, index) => (line === "file open" ? [`write in the main checkout ${checkouts[index] ?? ""}`] : [])),
      ],
      checkouts: written.length - gone,
      ...(missed.length === 0 ? {} : { incomplete: missed.join("; ") }),
    };
  } finally {
    target.kill("SIGKILL");
    await targetClosed;
    await Promise.all([...files.map((file) => rm(file, { force: true })), rm(directory, { recursive: true, force: true })]);
  }
}

/** Checks the sandbox once, beside whatever the daemon does, and says in its log what came of it; `close` cuts it short. */
export function checkSandboxOnce(options: {
  readonly pierHome: string;
  readonly onOpen: () => void;
  /** Tests say what the check finds. */
  readonly check?: typeof checkSandbox;
}): { close(): Promise<void> } {
  if (options.check === undefined && !signalSandboxAvailable()) return { close: async () => {} };
  const closing = new AbortController();
  const checking = (async () => {
    const found = await (options.check ?? checkSandbox)({ pierHome: options.pierHome, signal: closing.signal }).catch(
      (error: unknown): SandboxCheck => ({ open: [], checkouts: 0, incomplete: String(error) }),
    );
    // Told whatever became of the rest: a daemon that closes has still seen it.
    if (found.open.length > 0) {
      console.error(`THE SANDBOX OF RUNS HERE IS OPEN: a Run can ${found.open.join(", and ")} (T-1604).`);
      options.onOpen();
    }
    if (closing.signal.aborted) return;
    if (found.incomplete !== undefined) {
      console.error(`The sandbox of Runs here could not be checked in full: ${found.incomplete}`);
    } else if (found.open.length === 0) {
      const checkouts = found.checkouts === 0 ? "" : ` and writes in ${String(found.checkouts)} main checkout${found.checkouts === 1 ? "" : "s"}`;
      console.info(`Checked the sandbox of Runs here: it refuses signals to processes outside it${checkouts}.`);
    }
  })();
  return {
    close() {
      closing.abort();
      return checking;
    },
  };
}
