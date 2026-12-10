/**
 * `pier bg`: processes an agent starts to outlive its turns, such as a dev
 * server (docs/DESIGN.md §4.2, escape valve 4).
 *
 * The daemon starts each one detached, in a process group of its own, with the
 * daemon's environment minus every `PIER_*` variable. Without `PIER_RUN_ID` the
 * sweep that ends a Run's processes does not find it, and without the Run's
 * token it cannot act in Pier. It ends when it exits or someone stops it:
 * `pier bg stop`, or Kill on the web page's Runs panel.
 *
 * What is running is written to `bg.json`, with each process's start time as
 * `ps` reports it, so that a daemon that restarts still knows its processes,
 * and never mistakes a new process that got an old pid for one of them.
 */

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import { BACKGROUND_LIMITS, BACKGROUND_NAME_PATTERN, type BackgroundProcessDto } from "@pier/shared/protocol";

/** Why a request was refused, in words for the agent. */
export class BackgroundRefusal extends Error {
  override readonly name = "BackgroundRefusal";
}

export interface BackgroundStart {
  readonly name: string;
  readonly agentHandle: string;
  readonly command: readonly string[];
  readonly cwd: string;
}

export interface BackgroundProcesses {
  start(request: BackgroundStart): Promise<BackgroundProcessDto>;
  /** Kills the process's group: SIGTERM, then SIGKILL after the grace period. False when no such process runs. */
  stop(id: string): Promise<boolean>;
  list(): BackgroundProcessDto[];
  /** Stops watching, once what is running is on disk. The processes go on running; the next daemon picks them up. */
  close(): Promise<void>;
}

export interface BackgroundOptions {
  /** The daemon's state directory, normally `~/.pier`. */
  readonly pierHome: string;
  /** Called whenever a process started, stopped or exited. */
  readonly onChange: (processes: BackgroundProcessDto[]) => void;
  readonly graceMs?: number;
  /** How often processes started by an earlier daemon are checked for having exited. */
  readonly pollMs?: number;
}

/** At most this many at once, on one machine. */
const MAX_PROCESSES = 50;

interface Kept extends BackgroundProcessDto {
  /** `ps -o lstart=` of the pid when it started: tells it apart from a later process with the same pid. */
  readonly start_mark: string;
}

/** When the process with this pid started, as `ps` says; undefined when there is none. */
export async function startMarkOf(pid: number): Promise<string | undefined> {
  try {
    const { stdout } = await promisify(execFile)("ps", ["-o", "lstart=", "-p", String(pid)]);
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, and is someone else's. Not ours, then: a new process took the pid.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** Whether any process is left in the group the process with this pid leads, even when the leader is gone. */
const groupIsAlive = (pid: number): boolean => {
  try {
    process.kill(-pid, 0);
    return true;
  } catch {
    return false;
  }
};

const signalGroup = (pid: number, signal: NodeJS.Signals): void => {
  try {
    process.kill(-pid, signal);
  } catch {
    // Gone already.
  }
};

/** The daemon's environment without what an agent must not have, or what would tie the process to a Run. */
export function backgroundEnvironment(base: NodeJS.ProcessEnv, name: string): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(base).filter(([variable]) => !variable.startsWith("PIER_"))), PIER_BG_NAME: name };
}

const toDto = ({ start_mark: _mark, ...dto }: Kept): BackgroundProcessDto => dto;

export async function startBackgroundProcesses(options: BackgroundOptions): Promise<BackgroundProcesses> {
  const directory = join(options.pierHome, "bg");
  const stateFile = join(directory, "bg.json");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const running = new Map<string, Kept>();
  /** Names being started, as `handle/name`: taken before the first await, so starts at once cannot share one. */
  const starting = new Set<string>();

  // What an earlier daemon left running, and is still the same process.
  const recorded = (await readFile(stateFile, "utf8").then(JSON.parse, () => [])) as Kept[];
  for (const entry of Array.isArray(recorded) ? recorded : []) {
    // A group whose leader exited is still ours while any of it runs: no new process gets a pid that names a live group.
    const ours = isAlive(entry.pid) ? (await startMarkOf(entry.pid)) === entry.start_mark : groupIsAlive(entry.pid);
    if (ours) running.set(entry.id, entry);
  }

  let saving = Promise.resolve();
  const changed = (): void => {
    const snapshot = [...running.values()];
    // After a failed write the next one still runs: each writes the whole list.
    saving = saving.catch(() => undefined).then(async () => {
      const temporary = `${stateFile}.${process.pid}`;
      await writeFile(temporary, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
      await rename(temporary, stateFile);
    });
    saving.catch((error: unknown) => console.error("Recording background processes failed:", error));
    options.onChange(snapshot.map(toDto));
  };
  const exited = (id: string): void => {
    if (running.delete(id)) changed();
  };
  if (running.size !== (Array.isArray(recorded) ? recorded.length : 0)) changed();

  // A process lasts as long as its group: what the command started may outlive the command. A child of this
  // daemon says when it exits; the rest, and one an earlier daemon started, are looked at now and then.
  const poll = setInterval(() => {
    for (const entry of running.values()) if (!groupIsAlive(entry.pid)) exited(entry.id);
  }, options.pollMs ?? 5_000);
  poll.unref();

  return {
    async start({ name, agentHandle, command, cwd }) {
      if (!BACKGROUND_NAME_PATTERN.test(name)) throw new BackgroundRefusal(`"${name}" is not a name for a background process: use letters, digits, '-', '_' and '.'.`);
      if (command.length === 0 || command[0] === "") throw new BackgroundRefusal("Give the command to run after --.");
      // Beyond these the description could not be sent to the server, and the machine would drop out of its sight.
      if (command.length > BACKGROUND_LIMITS.arguments) throw new BackgroundRefusal(`A command has at most ${BACKGROUND_LIMITS.arguments} words.`);
      if (command.some((part) => part.length > BACKGROUND_LIMITS.argumentLength)) {
        throw new BackgroundRefusal(`Each word of a command has at most ${BACKGROUND_LIMITS.argumentLength} characters; put longer ones in a script.`);
      }
      // pier bg sends where it was run from; any other directory would depend on where the daemon happens to run.
      if (!isAbsolute(cwd)) throw new BackgroundRefusal(`Give the working directory as an absolute path, not "${cwd}".`);
      if (cwd.length > BACKGROUND_LIMITS.pathLength || join(directory, agentHandle, `${name}.log`).length > BACKGROUND_LIMITS.pathLength) {
        throw new BackgroundRefusal(`The working directory is too long: at most ${BACKGROUND_LIMITS.pathLength} characters.`);
      }
      // Each description is bounded, so the whole list fits one frame however many start at once.
      const description = JSON.stringify({ id: randomUUID(), name, agent_handle: agentHandle, command, cwd, pid: 2 ** 31, started_at: new Date().toISOString(), log_path: join(directory, agentHandle, `${name}.log`) });
      if (Buffer.byteLength(description) > BACKGROUND_LIMITS.descriptionBytes) {
        throw new BackgroundRefusal(`The command and its directory come to more than ${BACKGROUND_LIMITS.descriptionBytes} bytes; put a long command in a script.`);
      }
      const taken = [...running.values()].find((entry) => entry.agent_handle === agentHandle && entry.name === name);
      if (taken !== undefined) throw new BackgroundRefusal(`${name} is already running (pid ${taken.pid}). Stop it first: pier bg stop ${name}.`);
      const key = `${agentHandle}/${name}`;
      if (starting.has(key)) throw new BackgroundRefusal(`${name} is being started already.`);
      if (running.size + starting.size >= MAX_PROCESSES) throw new BackgroundRefusal(`${MAX_PROCESSES} background processes are running on this machine already.`);
      starting.add(key);
      try {
        const logDirectory = join(directory, agentHandle);
        await mkdir(logDirectory, { recursive: true, mode: 0o700 });
        const logPath = join(logDirectory, `${name}.log`);
        const log = await open(logPath, "w", 0o600);
        const [program, ...args] = command as [string, ...string[]];
        const child = spawn(program, args, { cwd, detached: true, stdio: ["ignore", log.fd, log.fd], env: backgroundEnvironment(process.env, name) });
        const spawned = new Promise<number>((resolve, reject) => {
          child.once("spawn", () => resolve(child.pid ?? 0));
          child.once("error", (error) => reject(new BackgroundRefusal(`Could not start ${program}: ${error.message}`)));
        });
        // The child has its own copy of the descriptor. Awaited together, so a command that cannot start
        // rejects here, as a refusal, and never as an unhandled rejection that ends the daemon.
        const [pid] = await Promise.all([spawned, log.close()]);
        child.unref();
        const entry: Kept = {
          id: randomUUID(),
          name,
          agent_handle: agentHandle,
          command: [...command],
          cwd,
          pid,
          started_at: new Date().toISOString(),
          log_path: logPath,
          start_mark: (await startMarkOf(pid)) ?? "",
        };
        running.set(entry.id, entry);
        child.once("exit", () => {
          if (!groupIsAlive(pid)) exited(entry.id);
        });
        changed();
        return toDto(entry);
      } finally {
        starting.delete(key);
      }
    },

    async stop(id) {
      const entry = running.get(id);
      if (entry === undefined) return false;
      signalGroup(entry.pid, "SIGTERM");
      const deadline = Date.now() + (options.graceMs ?? 3_000);
      // The whole group, not only its leader: a child that ignores SIGTERM outlives a leader that does not.
      while (groupIsAlive(entry.pid) && Date.now() < deadline) await sleep(50);
      if (groupIsAlive(entry.pid)) signalGroup(entry.pid, "SIGKILL");
      exited(id);
      return true;
    },

    list: () => [...running.values()].map(toDto),

    async close() {
      clearInterval(poll);
      await saving.catch(() => undefined);
    },
  };
}
