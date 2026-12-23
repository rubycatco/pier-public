/**
 * `pier bg`: processes an agent starts to outlive its turns, such as a dev
 * server (docs/DESIGN.md §4.2, daemon safeguard 5).
 * `pier bg <name> [--cwd <dir>] -- <command...>` starts one, `pier bg list` and `pier bg stop <name>` manage them.
 *
 * It does not go through OAR. The daemon starts each one with `spawn({ detached: true })`, in a process group of
 * its own (the recorded pid is the real `pgid`), with the
 * daemon's environment minus every `PIER_*` variable. Without `PIER_RUN_ID` the
 * sweep that ends a Run's processes does not find it, and without the Run's
 * token it cannot act in Pier. It ends when it exits or someone stops it:
 * `pier bg stop`, or Kill on the web page's Runs panel.
 *
 * What is running is written to `bg.json`, with each process's start time as
 * `ps` reports it, so that a daemon that restarts still knows its processes,
 * and never mistakes a new process that got an old pid for one of them.
 *
 * One that ended stays there for a day with how it ended, for the conversation
 * it was started in to show (T-1055), until the agent starts another of its name,
 * which takes its log. Only a daemon that started a process learns its exit code.
 */

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import {
  BACKGROUND_ENDED_KEPT_MS,
  BACKGROUND_LIMITS,
  BACKGROUND_NAME_PATTERN,
  type BackgroundEnd,
  type BackgroundEndedDto,
  type BackgroundOutput,
  type BackgroundProcessDto,
} from "@pier/shared/protocol";

import { readTail } from "./outputTail.ts";

/** Why a request was refused, in words for the agent. */
export class BackgroundRefusal extends Error {
  override readonly name = "BackgroundRefusal";
}

/** The daemon asked to start a process went before it answered: the command may have run, so it is not asked again (T-1598). */
export class BackgroundAnswerLost extends Error {
  override readonly name = "BackgroundAnswerLost";
}

/** Where a background process writes what it says. */
export const backgroundLogPath = (pierHome: string, agentHandle: string, name: string): string => join(pierHome, "bg", agentHandle, `${name}.log`);

export interface BackgroundStart {
  readonly name: string;
  readonly agentHandle: string;
  /** The Run that asks for it. */
  readonly runId: string;
  readonly command: readonly string[];
  readonly cwd: string;
}

export interface BackgroundProcesses {
  start(request: BackgroundStart): Promise<BackgroundProcessDto>;
  /** Kills the process's group: SIGTERM, then SIGKILL after the grace period. False when no such process runs. */
  stop(id: string): Promise<boolean>;
  list(): BackgroundProcessDto[];
  /** Those that ended in the last day, oldest first. */
  ended(): BackgroundEndedDto[];
  /**
   * The last `lines` lines a process wrote, running or ended. Null when it is not known any more, or its log is not
   * its own or cannot be read: whoever asks is always answered.
   */
  output(id: string, lines: number): Promise<BackgroundOutput | null>;
  /** Stops watching, once what is running is on disk. The processes go on running; the next daemon picks them up. */
  close(): Promise<void>;
}

export interface BackgroundOptions {
  /** The daemon's state directory, normally `~/.pier`. */
  readonly pierHome: string;
  /** Called whenever a process started, stopped or exited. */
  readonly onChange: (processes: BackgroundProcessDto[], ended: BackgroundEndedDto[]) => void;
  readonly graceMs?: number;
  /** How often processes started by an earlier daemon are checked for having exited. */
  readonly pollMs?: number;
}

/** At most this many at once, on one machine. */
const MAX_PROCESSES = 50;

interface Kept extends BackgroundProcessDto {
  /** `ps -o lstart=` of the pid when it started: tells it apart from a later process with the same pid. */
  readonly start_mark: string;
  /** The log's inode: a later process of the same name writes to a new file at the same path. */
  readonly log_inode?: number;
  /** How its command ended, while something it started still runs and keeps it listed. */
  exit?: Exit;
}

interface Exit {
  readonly code: number | null;
  readonly signal: string | null;
}

/** Kept in the same file: a daemon older than this finds no such process running and drops it. */
interface KeptEnded extends Kept {
  readonly run_id: string;
  readonly end: BackgroundEnd;
  /** When a daemon found it ended: what its day counts from when nobody saw it end. */
  readonly found_at: string;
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

const toDto = ({ start_mark: _mark, log_inode: _inode, exit: _exit, ...dto }: Kept): BackgroundProcessDto => dto;

const toEndedDto = ({ id, name, agent_handle, run_id, started_at, end }: KeptEnded): BackgroundEndedDto => ({ id, name, agent_handle, run_id, started_at, ...end });

const isExpired = ({ end, found_at }: KeptEnded): boolean => Date.now() - Date.parse(end.ended_at ?? found_at) > BACKGROUND_ENDED_KEPT_MS;

export async function startBackgroundProcesses(options: BackgroundOptions): Promise<BackgroundProcesses> {
  const directory = join(options.pierHome, "bg");
  const stateFile = join(directory, "bg.json");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const running = new Map<string, Kept>();
  /** Oldest first. */
  const ended = new Map<string, KeptEnded>();
  /** Being stopped: however its command then exits, it was stopped. */
  const stopping = new Set<string>();
  /** Children of this daemon whose exit it did not hear of yet: gone or not, how they ended is still to come. */
  const unheard = new Set<string>();
  /** Names being started, as `handle/name`: taken before the first await, so starts at once cannot share one. */
  const starting = new Set<string>();

  let saving = Promise.resolve();
  const changed = (): void => {
    const snapshot = [...running.values(), ...ended.values()];
    // After a failed write the next one still runs: each writes the whole list.
    saving = saving.catch(() => undefined).then(async () => {
      const temporary = `${stateFile}.${process.pid}`;
      await writeFile(temporary, JSON.stringify(snapshot, null, 2), { mode: 0o600 });
      await rename(temporary, stateFile);
    });
    saving.catch((error: unknown) => console.error("Recording background processes failed:", error));
    options.onChange([...running.values()].map(toDto), [...ended.values()].map(toEndedDto));
  };
  /** Moves one out of `running`. `endedAt` is null when it ended while no daemon looked. */
  const finish = (entry: Kept, endedAt: string | null): void => {
    running.delete(entry.id);
    const { exit, ...rest } = entry;
    // One a daemon older than this started: no conversation is known to show it.
    if (entry.run_id === undefined) return;
    const unseen = { exit_code: null, signal: null, ended_at: endedAt };
    const end: BackgroundEnd = stopping.has(entry.id)
      ? { ...unseen, outcome: "stopped" }
      : exit === undefined
        ? { ...unseen, outcome: "unknown" }
        : { outcome: "exited", exit_code: exit.code, signal: exit.signal, ended_at: endedAt };
    ended.set(entry.id, { ...rest, run_id: entry.run_id, end, found_at: new Date().toISOString() });
    for (const id of [...ended.keys()].slice(0, -BACKGROUND_LIMITS.ended)) ended.delete(id);
  };
  /** A process lasts as long as its group: what the command started may outlive the command. */
  const finishIfGone = (entry: Kept): boolean => {
    if (!running.has(entry.id) || unheard.has(entry.id) || groupIsAlive(entry.pid)) return false;
    finish(entry, new Date().toISOString());
    return true;
  };
  const dropExpired = (): boolean => {
    const expired = [...ended.values()].filter(isExpired);
    for (const { id } of expired) ended.delete(id);
    return expired.length > 0;
  };

  // What an earlier daemon left running, and is still the same process; and what ended, then or since.
  const recorded = (await readFile(stateFile, "utf8").then(JSON.parse, () => [])) as (Kept | KeptEnded)[];
  let differs = false;
  for (const entry of Array.isArray(recorded) ? recorded : []) {
    if ("end" in entry) {
      ended.set(entry.id, entry);
      continue;
    }
    // A group whose leader exited is still ours while any of it runs: no new process gets a pid that names a live group.
    const ours = isAlive(entry.pid) ? (await startMarkOf(entry.pid)) === entry.start_mark : groupIsAlive(entry.pid);
    if (ours) running.set(entry.id, entry);
    else {
      finish(entry, null);
      differs = true;
    }
  }
  if (dropExpired() || differs) changed();

  // A child of this daemon says when it exits; the rest, and one an earlier daemon started, are looked at now and then.
  const poll = setInterval(() => {
    const gone = [...running.values()].filter(finishIfGone).length > 0;
    if (dropExpired() || gone) changed();
  }, options.pollMs ?? 5_000);
  poll.unref();

  return {
    async start({ name, agentHandle, runId, command, cwd }) {
      if (!BACKGROUND_NAME_PATTERN.test(name)) throw new BackgroundRefusal(`"${name}" is not a name for a background process: use letters, digits, '-', '_' and '.'.`);
      if (command.length === 0 || command[0] === "") throw new BackgroundRefusal("Give the command to run after --.");
      // Beyond these the description could not be sent to the server, and the machine would drop out of its sight.
      if (command.length > BACKGROUND_LIMITS.arguments) throw new BackgroundRefusal(`A command has at most ${BACKGROUND_LIMITS.arguments} words.`);
      if (command.some((part) => part.length > BACKGROUND_LIMITS.argumentLength)) {
        throw new BackgroundRefusal(`Each word of a command has at most ${BACKGROUND_LIMITS.argumentLength} characters; put longer ones in a script.`);
      }
      // pier bg sends where it was run from; any other directory would depend on where the daemon happens to run.
      if (!isAbsolute(cwd)) throw new BackgroundRefusal(`Give the working directory as an absolute path, not "${cwd}".`);
      const logPath = backgroundLogPath(options.pierHome, agentHandle, name);
      if (cwd.length > BACKGROUND_LIMITS.pathLength || logPath.length > BACKGROUND_LIMITS.pathLength) {
        throw new BackgroundRefusal(`The working directory is too long: at most ${BACKGROUND_LIMITS.pathLength} characters.`);
      }
      // Each description is bounded, so the whole list fits one frame however many start at once.
      const description = JSON.stringify({ id: randomUUID(), name, agent_handle: agentHandle, run_id: runId, command, cwd, pid: 2 ** 31, started_at: new Date().toISOString(), log_path: logPath });
      if (Buffer.byteLength(description) > BACKGROUND_LIMITS.descriptionBytes) {
        throw new BackgroundRefusal(`The command and its directory come to more than ${BACKGROUND_LIMITS.descriptionBytes} bytes; put a long command in a script.`);
      }
      const taken = [...running.values()].find((entry) => entry.agent_handle === agentHandle && entry.name === name);
      if (taken !== undefined) throw new BackgroundRefusal(`${name} is already running (pid ${taken.pid}). Stop it first: pier bg stop ${name}.`);
      const key = `${agentHandle}/${name}`;
      if (starting.has(key)) throw new BackgroundRefusal(`${name} is being started already.`);
      if (running.size + starting.size >= MAX_PROCESSES) throw new BackgroundRefusal(`${MAX_PROCESSES} background processes are running on this machine already.`);
      starting.add(key);
      const startedAt = new Date().toISOString();
      try {
        await mkdir(dirname(logPath), { recursive: true, mode: 0o700 });
        const id = randomUUID();
        // A file of its own, moved over the log of the last process of this name once the command runs: a question
        // about that one never reads what this one writes, and a command that cannot start leaves its log as it was.
        const newLog = `${logPath}.${id}`;
        const log = await open(newLog, "wx", 0o600);
        try {
          const { ino } = await log.stat();
          const [program, ...args] = command as [string, ...string[]];
          const child = spawn(program, args, { cwd, detached: true, stdio: ["ignore", log.fd, log.fd], env: backgroundEnvironment(process.env, name) });
          // Listened for before anything is awaited: a short command has exited by the time `ps` answers.
          let exit: Exit | undefined;
          let onExit: (() => void) | undefined;
          child.once("exit", (code, signal) => {
            exit = { code, signal };
            onExit?.();
          });
          const pid = await new Promise<number>((resolve, reject) => {
            child.once("spawn", () => resolve(child.pid ?? 0));
            child.once("error", (error) => reject(new BackgroundRefusal(`Could not start ${program}: ${error.message}`)));
          });
          child.unref();
          for (const last of ended.values()) if (last.agent_handle === agentHandle && last.name === name) ended.delete(last.id);
          await rename(newLog, logPath).catch((error: unknown) => {
            signalGroup(pid, "SIGKILL");
            throw error;
          });
          const entry: Kept = {
            id,
            name,
            agent_handle: agentHandle,
            run_id: runId,
            command: [...command],
            cwd,
            pid,
            started_at: startedAt,
            log_path: logPath,
            start_mark: (await startMarkOf(pid)) ?? "",
            log_inode: ino,
          };
          running.set(id, entry);
          const exited = (): void => {
            if (exit === undefined) return;
            unheard.delete(id);
            entry.exit = exit;
            finishIfGone(entry);
          };
          unheard.add(id);
          exited();
          changed();
          onExit = () => {
            exited();
            changed();
          };
          return toDto(entry);
        } finally {
          await log.close();
          await rm(newLog, { force: true });
        }
      } finally {
        starting.delete(key);
      }
    },

    async stop(id) {
      const entry = running.get(id);
      if (entry === undefined) return false;
      stopping.add(id);
      signalGroup(entry.pid, "SIGTERM");
      const deadline = Date.now() + (options.graceMs ?? 3_000);
      // The whole group, not only its leader: a child that ignores SIGTERM outlives a leader that does not.
      while (groupIsAlive(entry.pid) && Date.now() < deadline) await sleep(50);
      if (groupIsAlive(entry.pid)) signalGroup(entry.pid, "SIGKILL");
      if (running.has(id)) {
        finish(entry, new Date().toISOString());
        changed();
      }
      stopping.delete(id);
      return true;
    },

    list: () => [...running.values()].map(toDto),
    ended: () => [...ended.values()].map(toEndedDto),

    async output(id, lines) {
      const entry = running.get(id) ?? ended.get(id);
      if (entry === undefined) return null;
      const log = await open(entry.log_path, "r").catch(() => undefined);
      if (log === undefined) return null;
      try {
        // The path may name the log of a later process of the same name by now; the file that was opened does not change.
        return (await log.stat()).ino === entry.log_inode ? await readTail(log, lines) : null;
      } catch (error) {
        console.error(`Reading the log of background process ${id} failed:`, error);
        return null;
      } finally {
        await log.close();
      }
    },

    async close() {
      clearInterval(poll);
      await saving.catch(() => undefined);
    },
  };
}
