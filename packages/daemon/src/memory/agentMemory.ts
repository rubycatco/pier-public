/**
 * An agent's memory: `MEMORY.md`, `notes/` and `skills/` in the agent's own
 * directory, kept under git and exchanged with the server's repository for the
 * agent (docs/DESIGN.md §4.4).
 *
 * The agent reads and writes plain files. Around each turn the daemon, not the
 * Run, commits what changed, fetches what a person or another machine pushed,
 * merges (where git cannot decide, the server's side wins), and pushes. A
 * session that goes on is shown what changed in MEMORY.md since it last saw
 * it, as a diff; a new session is shown the file. The maintenance notes (a
 * tidy at most once a week when memory changed, and a reminder to shorten a
 * MEMORY.md that has outgrown the index) are given only to non-Task sessions,
 * in a turn of their own while the session rests (`runs/runSupervisor.ts`).
 *
 * git's own directory is kept outside the agent's directory, so that neither
 * the agent nor its runtime takes that directory for a repository of code.
 *
 * Nothing here fails a turn: when git or the server is not to be had, the
 * files are still there and the agent still works.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { memoryIndexBlock, memoryTidyBlock, memoryUpdateBlock } from "./memoryBlocks.ts";
import { createPeriodicTidy, MEMORY_TIDY_INTERVAL_MS } from "./periodicTidy.ts";
import { createSizeReminder } from "./sizeReminder.ts";

/** A block to put above a session's input, and the recorded memory it shows: undefined when that is not known. */
export interface MemoryBlock {
  readonly text: string;
  readonly asOf: string | undefined;
}

/**
 * What became of a note Pier gave a session: the runtime took it, plainly refused it (or it could not be put
 * together, so the runtime never saw it), or it is not known which: the hand-over failed midway.
 */
export type NoteOutcome = "accepted" | "refused" | "unknown";

/** A turn's worth of looking after the memory, for a session at rest. */
export interface MaintenanceNote {
  /** The whole input of that turn. */
  readonly text: string;
  /** Call once the session was or was not given the text. */
  settle(outcome: NoteOutcome): Promise<void>;
}

/** What a Run's session needs of its agent's memory. */
export interface AgentMemory {
  /** Before a turn: records what the agent's sessions changed, and takes in what others did. */
  bringUpToDate(): Promise<void>;
  /** The `<memory-index>` block for a new session, or an empty string when there is nothing to show. */
  indexBlock(): Promise<MemoryBlock>;
  /**
   * The `<memory-update>` block for a session that goes on: what changed in MEMORY.md
   * since the session last saw it. An empty string when nothing did, or when that is not known.
   */
  updateBlockFor(sessionId: string): Promise<MemoryBlock>;
  /**
   * A turn of the session begins, and it has been shown the memory as of `asOf`, from the block it was given;
   * without one, as it is now. What was recorded after that block was made is shown at the session's next turn.
   */
  markSeen(sessionId: string, asOf?: string): Promise<void>;
  /**
   * After a turn of the session: records what changed, which the session knows of, then takes in what others did.
   * When another session of the agent had a turn at the same time, who wrote what cannot be told apart,
   * and the session is shown at its next turn what both wrote.
   */
  afterTurn(sessionId: string, endedWell?: boolean): Promise<void>;
  /**
   * A turn of the session began under the daemon before, which the session's Run outlived, and goes on under this
   * one; `tidying` when the turn is a tidy the runtime took. Whatever ran alongside it then is not known here, so it
   * counts as having run alongside another, as does any turn now under way.
   */
  turnGoesOn(sessionId: string, tidying: boolean): Promise<void>;
  /**
   * The note that asks the agent to tidy its memory, or to shorten a MEMORY.md that has outgrown what a new
   * session is shown, when one is due; otherwise undefined. A tidy that is due comes first, and says what the
   * other would. Asking takes the note, for every session of the agent: ask only for a session that is at
   * rest, `sessionId`, give it the note at once, and settle the note with what became of it. Only a note the
   * runtime plainly refused is due again before its time.
   */
  takeMaintenance(sessionId: string): Promise<MaintenanceNote | undefined>;
}

const MEMORY_FILE = "MEMORY.md";

/** The file's content, or an empty string when there is no such file. */
const readIfThere = (path: string): Promise<string> =>
  readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return "";
    throw error;
  });

/** Memory that is a file and nothing more: shown to new sessions, with no history, nothing exchanged, and no word about its size. */
export function fileMemory(directory: string): AgentMemory {
  return {
    bringUpToDate: () => Promise.resolve(),
    indexBlock: async () => ({ text: memoryIndexBlock(await readIfThere(join(directory, MEMORY_FILE)), join(directory, MEMORY_FILE)), asOf: undefined }),
    updateBlockFor: () => Promise.resolve({ text: "", asOf: undefined }),
    markSeen: () => Promise.resolve(),
    afterTurn: () => Promise.resolve(),
    turnGoesOn: () => Promise.resolve(),
    takeMaintenance: () => Promise.resolve(undefined),
  };
}

export interface GitMemoryOptions {
  /** The agent's own directory, where its memory files are. */
  readonly directory: string;
  /** Where git keeps the history of those files. Not inside `directory`. */
  readonly gitDirectory: string;
  /** The agent's handle, without the `@`: the author of what is committed here. */
  readonly handle: string;
  /** The agent's repository on the server, or any other git remote. */
  readonly remoteUrl: string;
  /** Value of the `Authorization` header for the remote. Never written to disk. */
  readonly authorization?: string;
  /** Told when exchanging with the remote starts to fail and when it works again. Default: `console.warn`. */
  readonly log?: (message: string) => void;
  /** How often the agent is asked to tidy its memory, when it has changed. 0: never. Default one week. */
  readonly tidyIntervalMs?: number;
  /** The clock for that. Default `Date.now`. */
  readonly now?: () => number;
}

/** Only these are the agent's memory. Whatever else is in its directory is left alone. */
const EXCLUDE = `# Written by the Pier daemon. Only the agent's memory is kept.
/*
!/${MEMORY_FILE}
!/notes/
!/skills/
`;

const BRANCH = "main";
const REMOTE_BRANCH = "refs/remotes/origin/main";
/** A remote that does not answer must not hold up a turn for long. */
const NETWORK_TIMEOUT_MS = 20_000;

interface Finished {
  /** Null when the process was killed or could not be started. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const exists = (path: string): Promise<boolean> =>
  stat(path).then(
    () => true,
    () => false,
  );

const firstLine = (finished: Finished): string =>
  finished.stderr
    .split("\n")
    .find((line) => line.trim() !== "" && !line.startsWith("hint:"))
    ?.replace(/^(fatal|error): /, "")
    .slice(0, 300) ?? "git gave no reason";

/** Where what a session has seen is recorded: a ref, so that the commit it names is never collected. */
const seenRef = (sessionId: string): string => `refs/pier/seen/${createHash("sha256").update(sessionId).digest("hex").slice(0, 40)}`;

/** The agent's memory under git, exchanged with `remoteUrl`. */
export function gitMemory(options: GitMemoryOptions): AgentMemory {
  const { directory, gitDirectory, handle, remoteUrl } = options;
  const log = options.log ?? ((message: string) => console.warn(message));

  // The daemon's own environment, with git told where things are and kept from its owner's
  // configuration: no signing, no hooks from templates, no credential helper that asks.
  const settings = [
    ...(options.authorization === undefined ? [] : [["http.extraHeader", `Authorization: ${options.authorization}`]]),
    // The remote is the Pier server, reached directly.
    ["http.proxy", ""],
    ["commit.gpgSign", "false"],
  ] as const;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LC_ALL: "C",
    GIT_DIR: gitDirectory,
    GIT_WORK_TREE: directory,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: `@${handle}`,
    GIT_AUTHOR_EMAIL: `${handle}@agents.pier.invalid`,
    GIT_COMMITTER_NAME: `@${handle}`,
    GIT_COMMITTER_EMAIL: `${handle}@agents.pier.invalid`,
    GIT_CONFIG_COUNT: String(settings.length),
    ...Object.fromEntries(settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${index}`, key], [`GIT_CONFIG_VALUE_${index}`, value]])),
  };
  const git = (args: readonly string[], timeout?: number): Promise<Finished> =>
    new Promise((resolve) => {
      execFile("git", [...args], { cwd: directory, env, timeout, maxBuffer: 16 * 1024 * 1024, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        resolve({ code, stdout, stderr: error !== null && code === null && stderr === "" ? error.message : stderr });
      });
    });
  /** Runs git and fails with what it said when it did not succeed. */
  const mustGit = async (args: readonly string[], timeout?: number): Promise<string> => {
    const finished = await git(args, timeout);
    if (finished.code !== 0) throw new Error(`git ${args[0]}: ${firstLine(finished)}`);
    return finished.stdout.trim();
  };
  const resolved = async (revision: string): Promise<string | undefined> => {
    const found = await git(["rev-parse", "--verify", "--quiet", `${revision}^{commit}`]);
    return found.code === 0 ? found.stdout.trim() : undefined;
  };

  let prepared: Promise<void> | undefined;
  /** Makes the repository, once, and points it at the remote. */
  const prepare = (): Promise<void> => {
    prepared ??= (async () => {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!(await exists(join(gitDirectory, "HEAD")))) {
        await mkdir(gitDirectory, { recursive: true, mode: 0o700 });
        await mustGit(["init", "--quiet", `--initial-branch=${BRANCH}`]);
      }
      await mkdir(join(gitDirectory, "info"), { recursive: true });
      await writeFile(join(gitDirectory, "info", "exclude"), EXCLUDE);
      await mustGit(["config", "remote.origin.url", remoteUrl]);
      await mustGit(["config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*"]);
    })().catch((error: unknown) => {
      // Tried again the next time: the directory may have been in the way only for now.
      prepared = undefined;
      throw error;
    });
    return prepared;
  };

  /** Commits what changed in the agent's memory files; `why`, when given, opens the message. */
  const commit = async (why?: string): Promise<void> => {
    await prepare();
    await mustGit(["add", "--all"]);
    const changed = (await mustGit(["diff", "--cached", "--name-only"])).split("\n").filter((name) => name !== "");
    const [first] = changed;
    if (first === undefined) return;
    const others = changed.length - 1;
    const what = `changed ${first}${others === 0 ? "" : ` and ${others} more`}`;
    await mustGit(["commit", "--quiet", "--message", `@${handle} ${why === undefined ? what : `${why}: ${what}`}`]);
  };

  /**
   * Ends a merge git could not decide by itself, taking for each undecided file what `theirs` has
   * of it: its content there, or its absence. Fails with `reason` when no file is undecided.
   */
  const settleAs = async (theirs: string, reason: string): Promise<void> => {
    const undecided = (await mustGit(["diff", "--name-only", "--diff-filter=U", "-z"])).split("\0").filter((path) => path !== "");
    if (undecided.length === 0) throw new Error(reason);
    for (const path of undecided) {
      const there = (await git(["cat-file", "-e", `${theirs}:${path}`])).code === 0;
      await mustGit(there ? ["checkout", "--theirs", "--", path] : ["rm", "--quiet", "--", path]);
    }
    await mustGit(["add", "--all"]);
    await mustGit(["commit", "--quiet", "--no-edit"]);
  };

  /**
   * Takes in what the remote has and gives it what is here. Where both changed the same lines,
   * or one changed a file the other removed, the remote's side is kept: what is there and not
   * here was put there by a person, or by this agent on another machine after it last looked here.
   */
  const exchange = async (): Promise<void> => {
    await mustGit(["fetch", "--quiet", "origin"], NETWORK_TIMEOUT_MS);
    const theirs = await resolved(REMOTE_BRANCH);
    const mine = await resolved("HEAD");
    if (theirs !== undefined && theirs !== mine) {
      const merged = await git(["merge", "--quiet", "--no-edit", "--allow-unrelated-histories", "--strategy-option=theirs", REMOTE_BRANCH]);
      if (merged.code !== 0) {
        try {
          await settleAs(REMOTE_BRANCH, `git merge: ${firstLine(merged)}`);
        } catch (error) {
          // Back to what was here before, so that the next turn records the agent's files and nothing half merged.
          await git(["merge", "--abort"]);
          throw error;
        }
      }
    }
    const head = await resolved("HEAD");
    if (head !== undefined && head !== theirs) {
      await mustGit(["push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`], NETWORK_TIMEOUT_MS);
    }
  };

  /** One thing at a time: every session of the agent works in the same files. */
  let queue: Promise<unknown> = Promise.resolve();
  const inOrder = <T>(work: () => Promise<T>): Promise<T> => {
    const result = queue.then(work);
    queue = result.catch(() => undefined);
    return result;
  };

  /** What is failing now, by what was being done. */
  const problems = new Map<string, string>();
  /** Does the work, and says so once when it starts to fail and once when it works again. */
  const attempt = async (what: string, work: () => Promise<void>): Promise<void> => {
    try {
      await work();
      if (problems.delete(what)) log(`Memory of @${handle}: ${what} works again.`);
    } catch (error) {
      const now = `${what} failed (${error instanceof Error ? error.message : String(error)})`;
      if (now !== problems.get(what)) log(`Memory of @${handle}: ${now}. Its files are untouched; this is tried again at the next turn.`);
      problems.set(what, now);
    }
  };
  /** Whether it worked: the files are recorded as they are now. */
  const record = async (why?: string): Promise<boolean> => {
    let recorded = false;
    await attempt("recording what changed", async () => {
      await commit(why);
      recorded = true;
    });
    return recorded;
  };
  const exchangeWithRemote = (): Promise<void> => attempt(`exchanging with ${remoteUrl}`, exchange);
  /**
   * What is recorded of the agent's memory now: the latest commit, or the empty tree while nothing has been
   * recorded. A session that began then has seen that there was nothing, and is shown the first of it later.
   */
  const recordedNow = async (): Promise<string> => (await resolved("HEAD")) ?? (await mustGit(["hash-object", "-t", "tree", "-w", "/dev/null"]));
  /** What the session was last recorded as having seen: a commit or the empty tree. Undefined when nothing is known of it. */
  const seenBy = async (sessionId: string): Promise<string | undefined> => {
    const found = await git(["rev-parse", "--verify", "--quiet", seenRef(sessionId)]);
    return found.code === 0 ? found.stdout.trim() : undefined;
  };
  const NOTING_SEEN = "noting what a session has seen";
  /**
   * Notes that the session has seen what is recorded now. Like everything here it never fails the turn it is part of:
   * a session whose note could not be made is shown more than it needs later, or nothing until the note can be made.
   */
  const markSeen = (sessionId: string, asOf?: string): Promise<void> =>
    attempt(NOTING_SEEN, async () => {
      await mustGit(["update-ref", seenRef(sessionId), asOf ?? (await recordedNow())]);
    });
  /** What is recorded now, or undefined when that cannot be read: then the session is marked as of when it is. */
  const recordedOrUnknown = async (): Promise<string | undefined> => {
    let now: string | undefined;
    await attempt(NOTING_SEEN, async () => {
      now = await recordedNow();
    });
    return now;
  };
  // Kept with git's files, outside the agent's directory: the agent has no reason to see or change it.
  const sizeReminder = createSizeReminder({ memoryFile: join(directory, MEMORY_FILE), stateFile: join(gitDirectory, "pier-size-reminder") });
  const periodicTidy = createPeriodicTidy({
    stateFile: join(gitDirectory, "pier-memory-tidy"),
    intervalMs: options.tidyIntervalMs ?? MEMORY_TIDY_INTERVAL_MS,
    ...(options.now === undefined ? {} : { now: options.now }),
  });
  /** The tree of what is recorded now; undefined while nothing, or nothing but an empty tree, is. */
  const recordedTree = async (): Promise<string | undefined> => {
    const head = await resolved("HEAD");
    if (head === undefined) return undefined;
    const tree = await mustGit(["rev-parse", `${head}^{tree}`]);
    const empty = await mustGit(["hash-object", "-t", "tree", "/dev/null"]);
    return tree === empty ? undefined : tree;
  };
  /** Sessions whose turn now is a tidy the runtime took. */
  const tidying = new Set<string>();
  /** A tidy was handed out and not yet settled: no other session gets a note meanwhile, not even the one about the size. */
  let tidyHandedOut = false;
  /** The note to tidy, when one is due and could be claimed. */
  const takeTidy = async (sessionId: string): Promise<MaintenanceNote | undefined> => {
    let note: MaintenanceNote | undefined;
    await attempt("looking at when the memory was last tidied", async () => {
      const due = await periodicTidy.due(await recordedTree());
      if (due === undefined) return;
      const text = memoryTidyBlock(await readIfThere(join(directory, MEMORY_FILE)), { ...due, directory });
      const takeBack = await periodicTidy.claim();
      tidyHandedOut = true;
      note = {
        text,
        settle: (outcome) =>
          inOrder(async () => {
            tidyHandedOut = false;
            if (outcome === "refused") {
              await attempt("taking back a tidy the runtime refused", takeBack);
              return;
            }
            if (outcome === "accepted") tidying.add(sessionId);
            // The tidy said what the note about the size would: that note counts as given too.
            await attempt("looking at the size of MEMORY.md", async () => {
              await sizeReminder.take();
            });
          }),
      };
    });
    return note;
  };
  /** The sessions in a turn now, each with whether another's turn ran alongside its own. */
  const inTurn = new Map<string, { alongsideAnother: boolean }>();

  return {
    bringUpToDate: () =>
      inOrder(async () => {
        await record();
        await exchangeWithRemote();
      }),

    // In order with everything else, so that what the block shows is what is recorded at that moment.
    indexBlock: () =>
      inOrder(async () => {
        const asOf = await recordedOrUnknown();
        return { text: memoryIndexBlock(await readIfThere(join(directory, MEMORY_FILE)), join(directory, MEMORY_FILE)), asOf };
      }),

    updateBlockFor: (sessionId) =>
      inOrder(async () => {
        const asOf = await recordedOrUnknown();
        const seen = await seenBy(sessionId);
        if (seen === undefined || asOf === undefined) return { text: "", asOf };
        const diff = await git(["diff", "--no-color", "--no-ext-diff", seen, asOf, "--", MEMORY_FILE]);
        return { text: diff.code === 0 ? memoryUpdateBlock(diff.stdout, join(directory, MEMORY_FILE)) : "", asOf };
      }),

    markSeen: (sessionId, asOf) =>
      inOrder(async () => {
        inTurn.delete(sessionId);
        for (const other of inTurn.values()) other.alongsideAnother = true;
        inTurn.set(sessionId, { alongsideAnother: inTurn.size > 0 });
        await markSeen(sessionId, asOf);
      }),

    afterTurn: (sessionId, endedWell = true) =>
      inOrder(async () => {
        const tidied = tidying.delete(sessionId);
        const turn = inTurn.get(sessionId);
        inTurn.delete(sessionId);
        // Whether anything was recorded since the session last looked: another session, before its own turn began,
        // may have taken in what the server had. This session was not shown that.
        const seen = await seenBy(sessionId);
        // Not known, when what is recorded cannot be read: then the session is shown it all again, as if something had.
        let nothingCameIn = seen === undefined;
        if (seen !== undefined) {
          await attempt(NOTING_SEEN, async () => {
            nothingCameIn = seen === (await recordedNow());
          });
        }
        const recorded = await record(tidied ? "periodic tidy" : undefined);
        // What the tidy left, before anything of others' comes in: what they changed counts for the next tidy.
        if (tidied && endedWell && recorded) {
          await attempt("noting what the tidy left", async () => {
            const tree = await recordedTree();
            if (tree !== undefined) await periodicTidy.settle(tree);
          });
        }
        // Before anything of others' comes in: the session knows what it wrote, and not what they did.
        // Unless something came in or another session wrote here meanwhile: then it is shown all of it again, its own lines too.
        if (nothingCameIn && !(turn?.alongsideAnother ?? inTurn.size > 0)) await markSeen(sessionId);
        await exchangeWithRemote();
      }),

    turnGoesOn: (sessionId, tidyingNow) =>
      inOrder(() => {
        for (const other of inTurn.values()) other.alongsideAnother = true;
        inTurn.set(sessionId, { alongsideAnother: true });
        if (tidyingNow) tidying.add(sessionId);
        return Promise.resolve();
      }),

    // In order with everything else: two sessions that come to rest at one moment are not both given a note.
    takeMaintenance: (sessionId) =>
      inOrder(async () => {
        if (tidyHandedOut) return undefined;
        const tidy = await takeTidy(sessionId);
        if (tidy !== undefined) return tidy;
        let text = "";
        await attempt("looking at the size of MEMORY.md", async () => {
          text = await sizeReminder.take();
        });
        // Given when asked: a runtime that will not take it is not asked again until the file has doubled.
        return text === "" ? undefined : { text, settle: () => Promise.resolve() };
      }),
  };
}
