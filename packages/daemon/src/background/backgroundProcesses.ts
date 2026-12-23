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
 *
 * One started with `wake` wakes its agent when its command ends by itself (T-1712). What counts is the command, not
 * its group: something it left running would keep its agent waiting for good. The end is written to `bg.json` in the
 * same write that takes the wake off the process, and stays there until the server took it (wakeReports.ts), apart
 * from the ended ones above, which make room for others. Stopping takes the wake off first, on disk too, so that a
 * daemon that goes while it stops one leaves nothing for the next to report. Its log is a file of its own under
 * `runs/`, which `<name>.log` leads to until the next of its name starts; a day after it was last needed it is deleted.
 */

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, mkdir, open, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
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
  type BackgroundWakeDto,
  type BackgroundWakeGrant,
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

/** Where one started with `wake` writes: a directory no process name leads into, since those logs end in `.log`. */
const wakingLogsOf = (pierHome: string, agentHandle: string): string => join(pierHome, "bg", agentHandle, "runs");

export interface BackgroundStart {
  readonly name: string;
  readonly agentHandle: string;
  /** The Run that asks for it. */
  readonly runId: string;
  readonly command: readonly string[];
  readonly cwd: string;
  /** Wake the agent once the command ended by itself, for this. */
  readonly wake?: string | undefined;
}

export interface BackgroundProcesses {
  /** One started with `wake` is answered with its `wake`, even when its command is over by then. */
  start(request: BackgroundStart): Promise<BackgroundProcessDto>;
  /**
   * Kills the process's group: SIGTERM, then SIGKILL after the grace period. False when no such process runs. Rejects
   * when it was stopped but the disk still says that its end wakes its agent.
   */
  stop(id: string): Promise<boolean>;
  list(): BackgroundProcessDto[];
  /** Those that ended in the last day, oldest first. */
  ended(): BackgroundEndedDto[];
  /** The ends that are to wake an agent and that the server has not taken, oldest first. */
  owed(): BackgroundWakeDto[];
  /** The server took these. */
  taken(ids: readonly string[]): void;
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
  /** Asks the server whether the Run may be woken by an end. Without it no process is started with `wake`. */
  readonly grantWake?: (runId: string) => Promise<BackgroundWakeGrant>;
  readonly graceMs?: number;
  /** How often processes started by an earlier daemon are checked for having exited. */
  readonly pollMs?: number;
}

/** At most this many at once, on one machine. */
const MAX_PROCESSES = 50;
/** How often logs nobody needs any more are looked for. */
const SWEEP_LOGS_MS = 60 * 60_000;

interface Kept extends BackgroundProcessDto {
  /** Taken off once the command ended or is being stopped. */
  wake?: (BackgroundWakeGrant & { readonly reason: string }) | undefined;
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

/** Kept in the same file: a daemon older than this drops it. */
interface KeptOwed {
  readonly owed: BackgroundWakeDto;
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

const toDto = ({ start_mark: _mark, log_inode: _inode, exit: _exit, wake, ...dto }: Kept): BackgroundProcessDto =>
  wake === undefined ? dto : { ...dto, wake: { wake_depth: wake.wake_depth, set_seq: wake.set_seq } };

const toEndedDto = ({ id, name, agent_handle, run_id, started_at, end }: KeptEnded): BackgroundEndedDto => ({ id, name, agent_handle, run_id, started_at, ...end });

const isExpired = ({ end, found_at }: KeptEnded): boolean => Date.now() - Date.parse(end.ended_at ?? found_at) > BACKGROUND_ENDED_KEPT_MS;

export async function startBackgroundProcesses(options: BackgroundOptions): Promise<BackgroundProcesses> {
  const directory = join(options.pierHome, "bg");
  const stateFile = join(directory, "bg.json");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const running = new Map<string, Kept>();
  /** Oldest first. */
  const ended = new Map<string, KeptEnded>();
  /** Oldest first. */
  const owed = new Map<string, BackgroundWakeDto>();
  /** Being stopped: however its command then exits, it was stopped. */
  const stopping = new Set<string>();
  /** Children of this daemon whose exit it did not hear of yet: gone or not, how they ended is still to come. */
  const unheard = new Set<string>();
  /** Names being started, as `handle/name`: taken before the first await, so starts at once cannot share one. */
  const starting = new Set<string>();

  let saving = Promise.resolve();
  /** The last write failed: tried again now and then, since the next daemon would go by what is on disk. */
  let unsaved = false;
  /** Settles once what is known now is on disk. */
  const save = (): Promise<void> => {
    const known = [...running.values(), ...ended.values(), ...[...owed.values()].map((each): KeptOwed => ({ owed: each }))];
    // Written out now, not when its turn comes: a wake taken off by then would be missing from it, and its owed end too.
    const state = JSON.stringify(known, null, 2);
    // After a failed write the next one still runs: each writes the whole list.
    saving = saving.catch(() => undefined).then(async () => {
      const temporary = `${stateFile}.${process.pid}`;
      await writeFile(temporary, state, { mode: 0o600 });
      await rename(temporary, stateFile);
      unsaved = false;
    });
    saving.catch((error: unknown) => {
      if (!unsaved) console.error("Recording background processes failed, and is tried again until it succeeds:", error);
      unsaved = true;
    });
    return saving;
  };
  /** The same, and says it to whoever listens. */
  const changed = (): Promise<void> => {
    const saved = save();
    options.onChange([...running.values()].map(toDto), [...ended.values()].map(toEndedDto));
    return saved;
  };
  /** How the command ended by itself, as far as this daemon knows. */
  const endOf = ({ exit }: Kept, endedAt: string | null): BackgroundEnd =>
    exit === undefined
      ? { outcome: "unknown", exit_code: null, signal: null, ended_at: endedAt }
      : { outcome: "exited", exit_code: exit.code, signal: exit.signal, ended_at: endedAt };
  /** The command is over: from here on its agent is owed the wake, once. `endedAt` as for `finish`. */
  const commandOver = (entry: Kept, endedAt: string | null): boolean => {
    const { wake, id, name, agent_handle, run_id, started_at, log_path } = entry;
    if (wake === undefined || run_id === undefined) return false;
    delete entry.wake;
    owed.set(id, { id, name, agent_handle, run_id, started_at, ...endOf(entry, endedAt), ...wake, log_path });
    return true;
  };
  /** Moves one out of `running`. `endedAt` is null when it ended while no daemon looked. */
  const finish = (entry: Kept, endedAt: string | null): void => {
    commandOver(entry, endedAt);
    running.delete(entry.id);
    const { exit: _exit, ...rest } = entry;
    // One a daemon older than this started: no conversation is known to show it.
    if (entry.run_id === undefined) return;
    const end: BackgroundEnd = stopping.has(entry.id) ? { outcome: "stopped", exit_code: null, signal: null, ended_at: endedAt } : endOf(entry, endedAt);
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

  /** A log is needed while its process is listed or its end is owed, and for a day after. */
  const sweepLogs = async (): Promise<void> => {
    const needed = new Set([...running.values(), ...ended.values(), ...owed.values()].map((entry) => entry.log_path));
    for (const agent of await readdir(directory, { withFileTypes: true })) {
      if (!agent.isDirectory()) continue;
      const logs = wakingLogsOf(options.pierHome, agent.name);
      for (const name of await readdir(logs).catch(() => [])) {
        const log = join(logs, name);
        const written = needed.has(log) ? undefined : await stat(log).catch(() => undefined);
        if (written !== undefined && Date.now() - written.mtimeMs > BACKGROUND_ENDED_KEPT_MS) await rm(log, { force: true });
      }
    }
  };
  const sweep = (): void => void sweepLogs().catch((error: unknown) => console.error("Deleting old logs of background processes failed:", error));

  // What an earlier daemon left running, and is still the same process; and what ended, then or since.
  const recorded = (await readFile(stateFile, "utf8").then(JSON.parse, () => [])) as (Kept | KeptEnded | KeptOwed)[];
  let differs = false;
  for (const entry of Array.isArray(recorded) ? recorded : []) {
    if ("owed" in entry) {
      owed.set(entry.owed.id, entry.owed);
      continue;
    }
    if ("end" in entry) {
      ended.set(entry.id, entry);
      continue;
    }
    // A group whose leader exited is still ours while any of it runs: no new process gets a pid that names a live group.
    const ours = isAlive(entry.pid) ? (await startMarkOf(entry.pid)) === entry.start_mark : groupIsAlive(entry.pid);
    if (ours) {
      running.set(entry.id, entry);
      // Only what it left behind still runs: when the command ended, nobody saw.
      if (!isAlive(entry.pid) && commandOver(entry, null)) differs = true;
    } else {
      finish(entry, null);
      differs = true;
    }
  }
  if (dropExpired() || differs) void changed();
  sweep();

  // A child of this daemon says when it exits; the rest, and one an earlier daemon started, are looked at now and then.
  const poll = setInterval(() => {
    const over = [...running.values()].filter((entry) => !unheard.has(entry.id) && !isAlive(entry.pid) && commandOver(entry, new Date().toISOString())).length > 0;
    const gone = [...running.values()].filter(finishIfGone).length > 0;
    if (dropExpired() || gone || over) void changed();
    else if (unsaved) void save();
  }, options.pollMs ?? 5_000);
  poll.unref();
  const sweeping = setInterval(sweep, SWEEP_LOGS_MS);
  sweeping.unref();

  return {
    async start({ name, agentHandle, runId, command, cwd, wake: reason }) {
      if (!BACKGROUND_NAME_PATTERN.test(name)) throw new BackgroundRefusal(`"${name}" is not a name for a background process: use letters, digits, '-', '_' and '.'.`);
      if (command.length === 0 || command[0] === "") throw new BackgroundRefusal("Give the command to run after --.");
      // Beyond these the description could not be sent to the server, and the machine would drop out of its sight.
      if (command.length > BACKGROUND_LIMITS.arguments) throw new BackgroundRefusal(`A command has at most ${BACKGROUND_LIMITS.arguments} words.`);
      if (command.some((part) => part.length > BACKGROUND_LIMITS.argumentLength)) {
        throw new BackgroundRefusal(`Each word of a command has at most ${BACKGROUND_LIMITS.argumentLength} characters; put longer ones in a script.`);
      }
      // pier bg sends where it was run from; any other directory would depend on where the daemon happens to run.
      if (!isAbsolute(cwd)) throw new BackgroundRefusal(`Give the working directory as an absolute path, not "${cwd}".`);
      const id = randomUUID();
      const namedLog = backgroundLogPath(options.pierHome, agentHandle, name);
      const logPath = reason === undefined ? namedLog : join(wakingLogsOf(options.pierHome, agentHandle), `${name}.${id}.log`);
      if (cwd.length > BACKGROUND_LIMITS.pathLength || logPath.length > BACKGROUND_LIMITS.pathLength) {
        throw new BackgroundRefusal(`The working directory is too long: at most ${BACKGROUND_LIMITS.pathLength} characters.`);
      }
      // Each description is bounded, so the whole list fits one frame however many start at once.
      const description = JSON.stringify({ id, name, agent_handle: agentHandle, run_id: runId, command, cwd, pid: 2 ** 31, started_at: new Date().toISOString(), log_path: logPath });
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
        if (reason !== undefined && options.grantWake === undefined) throw new BackgroundRefusal("This daemon cannot have you woken by a process's end. Nothing was started.");
        const grant = reason === undefined ? undefined : await options.grantWake?.(runId);
        const startedAt = new Date().toISOString();
        await mkdir(dirname(logPath), { recursive: true, mode: 0o700 });
        // A file of its own, moved over the log of the last process of this name once the command runs: a question
        // about that one never reads what this one writes, and a command that cannot start leaves its log as it was.
        const newLog = `${namedLog}.${id}`;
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
          // One that is to wake its agent keeps a name for its log that the next process of its name does not take.
          await (grant === undefined ? Promise.resolve() : link(newLog, logPath)).then(() => rename(newLog, namedLog)).catch((error: unknown) => {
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
            ...(grant === undefined || reason === undefined ? {} : { wake: { ...grant, reason } }),
          };
          running.set(id, entry);
          const exited = (): void => {
            if (exit === undefined) return;
            unheard.delete(id);
            entry.exit = exit;
            commandOver(entry, new Date().toISOString());
            finishIfGone(entry);
          };
          unheard.add(id);
          exited();
          const kept = changed();
          onExit = () => {
            exited();
            void changed();
          };
          if (grant === undefined) return toDto(entry);
          // A wake that is promised survives this daemon.
          await kept.catch(async () => {
            // Taken off first: the agent is told now, and not again by the end this causes.
            delete entry.wake;
            signalGroup(pid, "SIGKILL");
            running.delete(id);
            owed.delete(id);
            await changed().catch(() => undefined);
            throw new BackgroundRefusal("Its wake could not be written to this machine's disk, so it was stopped again.");
          });
          return { ...toDto(entry), wake: grant };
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
      // On disk before the signal: the next daemon must not take the end this causes for one of its own.
      // It is stopped also when the disk cannot be written: what is to be stopped may be what fills it.
      let written = true;
      if (entry.wake !== undefined) {
        delete entry.wake;
        written = await changed().then(() => true, () => false);
      }
      signalGroup(entry.pid, "SIGTERM");
      const deadline = Date.now() + (options.graceMs ?? 3_000);
      // The whole group, not only its leader: a child that ignores SIGTERM outlives a leader that does not.
      while (groupIsAlive(entry.pid) && Date.now() < deadline) await sleep(50);
      if (groupIsAlive(entry.pid)) signalGroup(entry.pid, "SIGKILL");
      if (running.has(id)) {
        finish(entry, new Date().toISOString());
        void changed();
      }
      stopping.delete(id);
      if (!written) {
        await save().catch(() => {
          throw new BackgroundRefusal(
            `Stopped ${entry.name}, but this machine's disk could not be written: if Pier's daemon restarts before it can be, the end of ${entry.name} wakes you all the same.`,
          );
        });
      }
      return true;
    },

    list: () => [...running.values()].map(toDto),
    ended: () => [...ended.values()].map(toEndedDto),
    owed: () => [...owed.values()],
    taken(ids) {
      const now = new Date();
      const known = ids.flatMap((id) => owed.get(id) ?? []);
      // From now its agent has a day to read it, however long ago it was written.
      for (const { id, log_path } of known) {
        owed.delete(id);
        void utimes(log_path, now, now).catch(() => undefined);
      }
      if (known.length > 0) void changed();
    },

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
      clearInterval(sweeping);
      await saving.catch(() => undefined);
      if (unsaved) await save().catch(() => undefined);
    },
  };
}
