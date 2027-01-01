/**
 * The models called with `pier exec` that are at work on this computer (`exec:start` / `panel:stop` -> `panel:event` /
 * `panel:answer`, T-2544). The daemon gives each a directory of its own with what the server sent, the pictures and a sign-in,
 * starts its process (execProcess.ts), and passes on what that writes down. A process outlives the daemon: the next one finds
 * it by its directory, so neither a restart nor an upgrade waits for it.
 */

import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { panelAnswerFrameSchema } from "@pier/shared/core";
import {
  EXEC_LIMITS,
  UUID_PATTERN,
  type DaemonFrame,
  type ExecCodeRequestFrame,
  type ExecStartFrame,
  type ModelUsageDto,
  type PanelAnswerFrame,
  type TokenUsage,
} from "@pier/shared/protocol";

import type { SignInGate } from "../runtime/loginGate.ts";
import { isRuntimeKind, type ModelUsage, type RunUsage, type RuntimeDriver, type RuntimeKind } from "../runtime/runtimeSession.ts";
import { findRunProcesses } from "../runs/processSweep.ts";
import { endExecProcesses } from "./endExec.ts";
import { findExecCode } from "./execCode.ts";
import { noSpending, readHostFile, writeHostFile, type ExecAnswer, type ExecJob } from "./execJob.ts";
import { execPlace, execsDirectory, ownOf } from "./execPlace.ts";
import { copySignIn, signInPath } from "./execSignIn.ts";
import { execSources, whyNotCode } from "./execSources.ts";
import { sendPictures, type TakenPicture } from "./madePictures.ts";

const ANSWER_KEPT_MS = 30 * 60_000;
/** Between two looks at what the processes wrote down. */
const LOOK_MS = 1_000;
/** A process that has gone is noticed by listing all there are: seldom, and not before it can have begun. */
const GONE_LOOK_MS = 15_000;
/** One asked to stop, or past its time, has this long to hand over; the server waits `EXEC_LIMITS.stopGraceMs`. A file that cannot be read is tried for as long at least. */
const HAND_OVER_MS = 10_000;
const PICTURE_TIMEOUT_MS = 60_000;
/** Between two tries to keep an answer on a disk that takes none, such as a full one. */
const KEEP_AGAIN_MS = 10_000;

export interface ExecRunnerOptions {
  readonly pierHome: string;
  readonly serverUrl: string;
  readonly runnerToken: string;
  /** `runnerDigest` of the token. */
  readonly runner: string;
  readonly loadDriver: (kind: RuntimeKind) => Promise<RuntimeDriver>;
  readonly loginOf?: (runtime: string) => SignInGate | undefined;
  /** The runtimes that can be called here (execSandboxCheck.ts). */
  readonly runtimes: () => Promise<ReadonlySet<RuntimeKind>>;
  /** Starts the process for a job; tests run it in this one. */
  readonly launch: (job: ExecJob) => void;
  readonly send: (frame: DaemonFrame, options?: { readonly keep: boolean; readonly repeatAs?: string; readonly keepUntil?: number }) => void;
  /** Settles once what was sent to be kept is on disk; fails while it cannot be, and tries again each time. */
  readonly persisted: () => Promise<void>;
  /** The calls whose answers an earlier daemon left to be sent, by id (`leftAnswers`). */
  readonly answered: ReadonlyMap<string, "report" | "empty">;
  readonly connected: () => boolean;
  readonly wireUsage: (usage: RunUsage) => TokenUsage;
  readonly wireUsageByModel: (parts: readonly ModelUsage[]) => { readonly by_model?: ModelUsageDto[] };
  readonly activityThrottleMs?: number;
  readonly lookMs?: number;
  readonly goneLookMs?: number;
  /** Whether any process of the call is there. */
  readonly alive?: (id: string) => Promise<boolean>;
  readonly killGraceMs?: number;
  readonly keepAgainMs?: number;
  readonly pictureRetryMs?: number;
}

export interface ExecRunner {
  /** Those at work, also one an earlier daemon started. */
  activeIds(): readonly string[];
  /** Whether something is being made ready that this daemon has to finish: a process it has not started yet. */
  preparing(): boolean;
  findCode(frame: ExecCodeRequestFrame): Promise<void>;
  start(frame: ExecStartFrame): void;
  /** Whether it is one of these. */
  stop(id: string): boolean;
  reconcileWelcome(live: readonly string[] | undefined): void;
  /** Leaves the processes to the next daemon. */
  close(): Promise<void>;
}

interface Active {
  readonly id: string;
  /** When the process is ended if it has not answered. */
  overAt: number;
  /** One an earlier daemon left whose `job.json` was not read yet: it may be of another pairing, so nothing is said of it. */
  unknown: boolean;
  /** Since when a file of its cannot be read. */
  unreadableSince: number | undefined;
  /** Undefined once the process has been started. */
  preparation: Promise<void> | undefined;
  stopped: boolean;
  startedAt: number;
  activitySent: { at: number; readAt: number } | undefined;
  finishing: boolean;
  /** Ends the sending of its pictures. */
  sendingPictures?: AbortController | undefined;
  /** Whether the runtime here has been signed in to another account since; unknown of one an earlier daemon started. */
  accountSwitched?: () => boolean;
}

/** What its process answered: the frame that says so, and the pictures that go before it. */
interface Answered {
  readonly frame: PanelAnswerFrame;
  readonly made: readonly TakenPicture[];
}

const PROXIES = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"];

/**
 * What of the daemon's environment the process gets: enough to find programs and the owner's sign-ins, and no key anyone set
 * there, which the model could read. Its temporary directory is the call's: what the process makes there is for its runtime.
 */
export function execProcessEnv({ id, pierHome, runtime }: Pick<ExecJob, "id" | "pierHome" | "runtime">, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const place = execPlace(pierHome, id);
  const kept = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "LANG", "LC_ALL", "LC_CTYPE", "TZ", "CODEX_HOME", "CLAUDE_CONFIG_DIR", ...PROXIES];
  return {
    ...Object.fromEntries(kept.flatMap((name) => (base[name] === undefined ? [] : [[name, base[name]]]))),
    TMPDIR: place.tmp,
    ...(runtime === "grok" ? { GROK_AUTH_PATH: signInPath(runtime, place) } : {}),
    PIER_RUN_ID: id,
  };
}

const failed = (reason: string, outcome: ExecAnswer["outcome"] = "failed"): ExecAnswer => ({ outcome, reason, ...noSpending() });

export async function createExecRunner(options: ExecRunnerOptions): Promise<ExecRunner> {
  const { pierHome, send } = options;
  const active = new Map<string, Active>();
  const alive = options.alive ?? (async (id: string) => (await findRunProcesses(id)).length > 0);
  const closing = new AbortController();

  const remove = (id: string): Promise<void> =>
    rm(execPlace(pierHome, id).root, { recursive: true, force: true }).catch((error: unknown) => console.error(`Removing the directory of called model ${id} failed; the next start tries again:`, error));

  /** An answer as it is sent. Fails for one the server would not take, and would say nothing of. */
  function answeredBy({ id, accountSwitched }: Active, answer: ExecAnswer): Answered {
    const frame = panelAnswerFrameSchema.parse({
      type: "panel:answer",
      panel_run_id: id,
      outcome: answer.outcome,
      ...(answer.output === undefined ? {} : { output: answer.output }),
      ...(answer.failure === undefined ? {} : { error_class: answer.failure.slice(0, 100) }),
      ...(answer.reason === undefined ? {} : { reason: answer.reason.slice(0, 2_000) }),
      ...(answer.resetsAt === undefined ? {} : { resets_at: answer.resetsAt.slice(0, 100) }),
      ...(answer.limitType === undefined ? {} : { limit_type: answer.limitType.slice(0, 100) }),
      ...(answer.model === undefined || answer.model === "" ? {} : { model: answer.model.slice(0, 200) }),
      ...(answer.usage === null ? {} : { usage: options.wireUsage(answer.usage) }),
      ...options.wireUsageByModel(answer.usageByModel),
      ...(accountSwitched?.() === true ? { account_switched: true } : {}),
      ended_at: answer.endedAt,
      ...(answer.left === undefined ? {} : { missing_pictures: answer.left }),
    } satisfies PanelAnswerFrame);
    return { frame, made: answer.made ?? [] };
  }

  /** Whether what was sent is on disk. */
  const isKept = (id: string): Promise<boolean> =>
    options.persisted().then(
      () => true,
      (error: unknown) => (console.error(`Keeping the answer of called model ${id} failed; its directory stays until that works:`, error), false),
    );

  /** The answer with what the server did not get of the pictures it made, which go before it: the answer ends the call. "leave" when this daemon closes meanwhile, and the next one has to do it. */
  async function afterPictures(entry: Active, { frame, made }: Answered): Promise<PanelAnswerFrame | "leave"> {
    // Before anything is waited for: whoever stops it from now on ends this.
    const over = (entry.sendingPictures = new AbortController());
    const left = Math.min(EXEC_LIMITS.madePicturesMs, entry.overAt - HAND_OVER_MS - Date.now());
    const signal = AbortSignal.any([over.signal, closing.signal, left > 0 ? AbortSignal.timeout(left) : AbortSignal.abort()]);
    const missing = await sendPictures(entry.id, execPlace(pierHome, entry.id), made, { serverUrl: options.serverUrl, runnerToken: options.runnerToken, signal, retryMs: options.pictureRetryMs });
    if (closing.signal.aborted && missing.some((each) => each.place !== undefined)) return "leave";
    return missing.length === 0 ? frame : { ...frame, missing_pictures: [...missing, ...(frame.missing_pictures ?? [])] };
  }

  /** Sends the answer, and once it is kept takes away all there was of the call. */
  async function finish(entry: Active, answer: Answered): Promise<void> {
    if (entry.finishing) return;
    entry.finishing = true;
    const { id } = entry;
    const frame = await afterPictures(entry, answer);
    if (frame === "leave") return;
    send(frame, { keep: true, repeatAs: `panel_answer ${id}`, keepUntil: Date.now() + ANSWER_KEPT_MS });
    let safe = await isKept(id);
    await endExecProcesses(id, execPlace(pierHome, id), options.killGraceMs === undefined ? {} : { graceMs: options.killGraceMs }).catch((error: unknown) => console.error(`Ending what called model ${id} left failed:`, error));
    // Until then the answer its process wrote is the only one that outlives this daemon: the next finds it there, and sends it again.
    while (!safe && !closing.signal.aborted) {
      // oxlint-disable-next-line no-await-in-loop
      await sleep(options.keepAgainMs ?? KEEP_AGAIN_MS, undefined, { signal: closing.signal, ref: false }).catch(() => undefined);
      // oxlint-disable-next-line no-await-in-loop
      safe = await isKept(id);
    }
    if (!safe) return;
    await remove(id);
    active.delete(id);
  }
  /** The same, not waited for: a look at them all must not wait for the pictures of one. */
  const end = (entry: Active, answer: Answered): void => void finish(entry, answer).catch((error: unknown) => console.error(`Ending executor ${entry.id} failed:`, error));

  /** What `reading` a file of a call gives, undefined when there is none. While it cannot be read, "later": the next look tries again; and "never" once the call's time is up. */
  async function tried<Content extends object>(entry: Active, reading: () => Promise<Content | undefined>): Promise<Content | "later" | "never" | undefined> {
    try {
      const content = await reading();
      entry.unreadableSince = undefined;
      return content;
    } catch (error) {
      const now = Date.now();
      if (entry.unreadableSince === undefined) console.error(`Reading what called model ${entry.id} left failed; it is tried again:`, error);
      entry.unreadableSince ??= now;
      return now < Math.max(entry.overAt, entry.unreadableSince + HAND_OVER_MS) ? "later" : "never";
    }
  }
  const readAnswer = (entry: Active) =>
    tried(entry, async () => {
      const answer = await readHostFile(execPlace(pierHome, entry.id), "answer");
      return answer === undefined ? undefined : answeredBy(entry, answer);
    });

  /** Cleans up without replacing anything already kept for this call. */
  async function discard(entry: Active, started: boolean): Promise<void> {
    entry.finishing = true;
    const { id } = entry;
    if (started) await endExecProcesses(id, execPlace(pierHome, id)).catch(() => undefined);
    await remove(id);
    active.delete(id);
  }

  /** Reads what one that an earlier daemon left is; takes it away when it never started, was answered already, or is of another pairing. Says whether it is one of these now. */
  async function recognize(entry: Active): Promise<boolean> {
    const { id } = entry;
    // Its answer is kept to be sent, and only its directory was left: whatever else were said of it would take that answer's place.
    const job = options.answered.get(id) === "report" ? "answered" : await tried(entry, () => readHostFile(execPlace(pierHome, id), "job"));
    if (job === "later") return false;
    if (typeof job === "object" && job.runner === options.runner) {
      entry.unknown = false;
      if (!entry.stopped) entry.overAt = job.deadlineAt + HAND_OVER_MS;
      return true;
    }
    // Nor is anything said of one that could never be read: by then the server has stopped waiting for it.
    await discard(entry, job !== undefined);
    return false;
  }

  /** Looks at what the processes wrote down. */
  async function look(entry: Active): Promise<void> {
    if (entry.finishing || entry.preparation !== undefined || (entry.unknown && !(await recognize(entry)))) return;
    const answer = await readAnswer(entry);
    if (answer === "later") return;
    // The link already sends the failure. Only a report can add to it.
    if (options.answered.get(entry.id) === "empty" && (answer === "never" || !answer?.frame.output?.trim())) return discard(entry, true);
    if (answer === "never") return end(entry, answeredBy(entry, failed("Its answer is there, but could not be read.", entry.stopped ? "aborted" : "failed")));
    if (answer !== undefined) return end(entry, answer);
    const activity = await readHostFile(execPlace(pierHome, entry.id), "activity").catch(() => undefined);
    const now = Date.now();
    if (activity !== undefined && options.connected() && activity.at !== entry.activitySent?.at && now - (entry.activitySent?.readAt ?? 0) >= (options.activityThrottleMs ?? 5_000)) {
      entry.activitySent = { at: activity.at, readAt: now };
      send({ type: "panel:event", panel_run_id: entry.id, summary: activity.summary, last_activity_at: new Date(activity.at).toISOString() });
    }
    if (now >= entry.overAt) return end(entry, answeredBy(entry, failed("It was stopped, and did not hand over what it had.", entry.stopped ? "aborted" : "timed_out")));
  }

  /** Ends one whose process has gone without a word, such as after the computer restarted. */
  async function lookGone(entry: Active): Promise<void> {
    if (entry.finishing || entry.preparation !== undefined || entry.unknown || options.answered.has(entry.id) || Date.now() - entry.startedAt < (options.goneLookMs ?? GONE_LOOK_MS) || (await alive(entry.id))) return;
    // Its last act is to write the answer. One that cannot be read is for `look`.
    const answer = await readAnswer(entry);
    if (answer !== "later" && answer !== "never") end(entry, answer ?? answeredBy(entry, failed("Its process ended without an answer.")));
  }

  const all = (work: (entry: Active) => Promise<void>): (() => void) => {
    let busy = false;
    return () => {
      if (busy || closing.signal.aborted) return;
      busy = true;
      void Promise.allSettled([...active.values()].map(work)).finally(() => (busy = false));
    };
  };
  const add = (id: string, startedAt: number, deadlineAt: number): Active => {
    const entry: Active = { id, overAt: deadlineAt + HAND_OVER_MS, unknown: false, unreadableSince: undefined, preparation: undefined, stopped: false, startedAt, activitySent: undefined, finishing: false };
    active.set(id, entry);
    return entry;
  };

  /** Those an earlier daemon left. Anything else in there is what could not be taken away. */
  async function takeOver(): Promise<void> {
    for (const id of await readdir(execsDirectory(pierHome)).catch(() => [])) {
      if (!UUID_PATTERN.test(id)) {
        // oxlint-disable-next-line no-await-in-loop
        await rm(execPlace(pierHome, id).root, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      const now = Date.now();
      // Until its job is read: by then the server waits for none that was called before now.
      const entry = add(id, now, now + EXEC_LIMITS.runMs + EXEC_LIMITS.settleGraceMs);
      entry.unknown = true;
      // oxlint-disable-next-line no-await-in-loop -- a handful at most.
      await recognize(entry);
    }
  }
  await takeOver();
  // Not while they are taken over: until this returns, its caller has nothing to send with.
  const looking = setInterval(all(look), options.lookMs ?? LOOK_MS);
  const lookingGone = setInterval(all(lookGone), options.goneLookMs ?? GONE_LOOK_MS);
  looking.unref();
  lookingGone.unref();

  async function fetchPicture(id: string, picture: ExecStartFrame["pictures"][number]): Promise<Buffer> {
    const answer = await fetch(new URL(`/api/runner/execs/${id}/pictures/${picture.id}`, options.serverUrl), {
      headers: { authorization: `Bearer ${options.runnerToken}` },
      signal: AbortSignal.timeout(PICTURE_TIMEOUT_MS),
    });
    if (!answer.ok) throw new Error(`The picture ${picture.name} could not be fetched: the server answered ${String(answer.status)}.`);
    const bytes = Buffer.from(await answer.arrayBuffer());
    if (bytes.length > EXEC_LIMITS.pictureBytes) throw new Error(`The picture ${picture.name} is larger than an executor is given.`);
    return bytes;
  }

  /** Makes everything ready, and starts the process; or says why it does not start. */
  async function prepare(entry: Active, frame: ExecStartFrame, deadlineAt: number): Promise<ExecAnswer | undefined> {
    const { panel_run_id: id, runtime: kind } = frame;
    if (!isRuntimeKind(kind) || !(await options.runtimes()).has(kind)) return failed(`This computer cannot run ${kind} in the sandbox an executor needs.`, "unsupported");
    const kept = frame.code === undefined ? undefined : whyNotCode(kind, frame.code.repo_key, await execSources(pierHome));
    if (kept !== undefined) return failed(`It was not started: ${kept}.`, "unsupported");

    const place = execPlace(pierHome, id);
    await Promise.all([...ownOf(place), place.materials, place.pictures, place.host].map((directory) => mkdir(directory, { recursive: true, mode: 0o700 })));
    await Promise.all([
      ...frame.files.map(({ name, text }) => writeFile(join(place.materials, plainName(name)), text, { mode: 0o600 })),
      ...frame.pictures.map(async (picture) => writeFile(join(place.materials, plainName(picture.name)), await fetchPicture(id, picture), { mode: 0o600 })),
    ]);
    const copy = () => copySignIn(kind, place, { pierHome, forMs: deadlineAt - Date.now(), renew: async (env) => (await options.loadDriver(kind)).listModels?.(pierHome, env) });
    // Not while the owner's sign-in is being changed.
    const gate = options.loginOf?.(kind);
    if (gate === undefined) await copy();
    else {
      const { generation } = await gate.open(copy);
      entry.accountSwitched = () => gate.generation() !== generation;
    }
    if (entry.stopped) return failed("It was stopped before it began.", "aborted");

    const job: ExecJob = {
      id,
      runner: options.runner,
      pierHome,
      runtime: kind,
      ...(frame.model === undefined ? {} : { model: frame.model }),
      ...(frame.effort === undefined ? {} : { effort: frame.effort }),
      ...(frame.claude_account === undefined ? {} : { account: frame.claude_account }),
      prompt: frame.prompt,
      ...(frame.code === undefined ? {} : { code: frame.code }),
      deadlineAt,
    };
    await writeHostFile(place, "job", job);
    options.launch(job);
    return undefined;
  }

  /** Asks one to hand over what it has. */
  function ask(entry: Active): void {
    // Its report is there: only its pictures keep it.
    entry.sendingPictures?.abort();
    if (entry.stopped || entry.finishing) return;
    entry.stopped = true;
    entry.overAt = Date.now() + HAND_OVER_MS;
    const tell = () => writeHostFile(execPlace(pierHome, entry.id), "stop", {}).catch((error: unknown) => console.error(`Stopping called model ${entry.id} failed:`, error));
    if (entry.preparation === undefined) void tell();
    // Being made ready: `prepare` sees it, or has just started the process.
    else void entry.preparation.then(() => (entry.finishing ? undefined : tell()));
  }

  return {
    activeIds: () => [...active.keys()],
    preparing: () => [...active.values()].some(({ preparation }) => preparation !== undefined),
    async findCode({ type: _type, request_id, ...request }) {
      const answer = await execSources(pierHome)
        .then((sources) => findExecCode(request, { pierHome, sources }))
        .catch((error: unknown) => ({ outcome: "invalid_repo" as const, reason: (error instanceof Error ? error.message : String(error)).slice(0, 2_000) }));
      send({ type: "exec:code", request_id, ...answer });
    },
    start(frame) {
      if (closing.signal.aborted || active.has(frame.panel_run_id)) return;
      const now = Date.now();
      const deadlineAt = now + Math.min(frame.timeout_ms, EXEC_LIMITS.runMs);
      const entry = add(frame.panel_run_id, now, deadlineAt);
      entry.preparation = prepare(entry, frame, deadlineAt)
        .catch((error: unknown) => failed(error instanceof Error ? error.message : String(error)))
        .then((refused) => {
          entry.preparation = undefined;
          entry.startedAt = Date.now();
          if (refused !== undefined) return finish(entry, answeredBy(entry, refused));
        });
    },
    stop(id) {
      const entry = active.get(id);
      if (entry !== undefined) ask(entry);
      return entry !== undefined;
    },
    reconcileWelcome(live) {
      if (live === undefined) return;
      for (const entry of active.values()) if (!live.includes(entry.id)) ask(entry);
    },
    async close() {
      closing.abort();
      clearInterval(looking);
      clearInterval(lookingGone);
      await Promise.all([...active.values()].map(({ preparation }) => preparation));
    },
  };
}

/** The server names a file for the prompt; a name is no path. */
function plainName(name: string): string {
  if (!/^[\w.-]+$/.test(name) || name.startsWith(".")) throw new Error(`"${name}" is no name for a file.`);
  return name;
}
