/**
 * The process of one called model (T-2544): makes its copy of the code, opens its runtime in the sandbox, puts the question
 * and writes the answer down for the daemon (execJob.ts). It is started like a Run's process (runs/host/main.ts), with the
 * call's id in its environment, by which everything it started is ended after it.
 *
 * What the model wrote counts however it ended: at the deadline, or asked to stop, it hands over its last words.
 */

import { homedir } from "node:os";
import { join } from "node:path";

import { EXEC_TRUSTED_RUNTIMES, OWN_CLAUDE_ACCOUNT, PANEL_LIMITS } from "@pier/shared/protocol";

import { openTranscript } from "../runs/transcripts.ts";
import { claudeAccountsDirectory, onClaudeAccount } from "../runtime/claudeAccounts.ts";
import type { ExecSandbox } from "../runtime/execSandbox.ts";
import { grokSignInEndsEarly } from "../runtime/grokHome.ts";
import { loadRuntimeDriver } from "../runtime/oarAdapter.ts";
import { RuntimeRefusedError, RuntimeUnavailableError, type RuntimeDriver, type RuntimeKind, type RuntimeSession, type TurnOutcome } from "../runtime/runtimeSession.ts";
import { copyExecCode } from "./execCode.ts";
import { copyDependencies, type Dependencies } from "./execDependencies.ts";
import { noSpending, readHostFile, writeHostFile, type ExecAnswer, type ExecJob } from "./execJob.ts";
import { execPlace, ownOf, type ExecPlace } from "./execPlace.ts";
import { ABOUT_PICTURES, leavePictures, takePictures, writeReader } from "./madePictures.ts";

export interface ExecProcessOptions {
  /** `home` is where the runtime keeps what is Pier's: for Grok its own home. Tests give a scripted one. */
  readonly loadDriver?: (kind: RuntimeKind, home: string) => Promise<RuntimeDriver>;
  readonly stopPollMs?: number;
  /** What the pictures it made are read with, in the place of Node in the sandbox. */
  readonly reader?: string;
}

const STOP_POLL_MS = 500;
/** How long a model that has answered may still wait for what it left running, which may give it another turn. */
const LEFT_RUNNING_MS = 3 * 60_000;
const ACTIVITY_EVERY_MS = 2_000;
/** Ending a runtime takes a moment, and the daemon ends what is left: well before that, at `HAND_OVER_MS` (execRunner.ts), the answer has to be there. */
const DISPOSE_WITHIN_MS = 5_000;
/** How long the report waits for the pictures to be taken: a moment, on a computer that is not swamped. */
const TAKE_PICTURES_WITHIN_MS = 30_000;

/** Runs the call in `job`, and writes its answer. Never throws for what the runtime does. */
export async function runExecProcess(job: ExecJob, options: ExecProcessOptions = {}): Promise<void> {
  const place = execPlace(job.pierHome, job.id);
  const ending = Promise.withResolvers<"timed_out" | "aborted">();
  const deadline = setTimeout(() => ending.resolve("timed_out"), Math.max(0, job.deadlineAt - Date.now()));
  const asked = setInterval(() => {
    // One that cannot be read now is read the next time.
    void readHostFile(place, "stop").then((stop) => stop !== undefined && ending.resolve("aborted"), () => undefined);
  }, options.stopPollMs ?? STOP_POLL_MS);
  const answer = await answered(job, place, ending.promise, options).catch((error: unknown): ExecAnswer => ({ ...failureOf(error), ...noSpending() }));
  clearTimeout(deadline);
  clearInterval(asked);
  await writeHostFile(place, "answer", answer);
}

function failureOf(error: unknown): Pick<ExecAnswer, "outcome" | "reason" | "failure"> {
  const reason = error instanceof Error ? error.message : String(error);
  if (error instanceof RuntimeUnavailableError) return { outcome: "unsupported", reason };
  return { outcome: "failed", reason, ...(error instanceof RuntimeRefusedError ? { failure: error.failure } : {}) };
}

/** The model's last words: what it wrote since it last used a tool, or else what it wrote last. */
export function lastWords(): { readonly heard: (text: string | null) => void; readonly said: () => string } {
  let since: string[] = [];
  let last = "";
  return {
    heard(text) {
      if (text === null) since = [];
      else {
        since.push(text);
        last = text;
      }
    },
    said: () => (since.length > 0 ? since.join("\n\n") : last).trim(),
  };
}

/** What the runtime's processes are given, as changes to this one's environment, which the daemon has cut down already (execRunner.ts). */
export function execSessionEnv(kind: RuntimeKind, place: ExecPlace): Record<string, string> {
  return {
    TMPDIR: place.tmp,
    // The owner's settings are closed to it, and git stops where it cannot read them.
    GIT_CONFIG_GLOBAL: "/dev/null",
    // pnpm would fetch the version a repository names into its store, which is closed.
    npm_config_manage_package_manager_versions: "false",
    pnpm_config_manage_package_manager_versions: "false",
    pnpm_config_pm_on_fail: "ignore",
    // Claude Code finds the keychain, and with it its sign-in, by the owner's home.
    ...(kind === "claude" ? { CLAUDE_CODE_TMPDIR: place.tmp } : { HOME: place.home }),
    ...(kind === "codex" ? { CODEX_HOME: join(place.home, ".codex") } : {}),
    // Its copy of the sign-in lasts as long as the call may, and cannot be renewed (execSignIn.ts).
    ...(kind === "grok" ? grokSignInEndsEarly(0) : {}),
  };
}

function sandboxOf(job: ExecJob, place: ExecPlace, objects: string | undefined): ExecSandbox {
  const { account } = job;
  const claude = account === undefined || account.name === OWN_CLAUDE_ACCOUNT ? process.env.CLAUDE_CONFIG_DIR || homedir() : join(claudeAccountsDirectory(job.pierHome), account.name);
  return {
    own: ownOf(place),
    read: [...(objects === undefined ? [] : [objects]), ...(job.runtime === "claude" ? [join(claude, ".claude.json"), join(homedir(), "Library", "Keychains")] : [])],
    pierHome: job.pierHome,
    host: place.host,
  };
}

/** What it is told of where it works; the question itself is the server's (server/src/execs/prompt.ts). */
export function aboutThePlace(kind: RuntimeKind, place: ExecPlace, dependencies: Dependencies | undefined): string {
  return [
    `You were called once, through Pier, to look at something and report on it. Your directory is ${place.work}. A sandbox keeps you to it: you cannot read or write other people's files on this computer, open programs, or leave anything running when you are done. A refusal of the system's is that sandbox: go on without, and say in your report what you could not check for it.`,
    ABOUT_PICTURES,
    ...(EXEC_TRUSTED_RUNTIMES.includes(kind) ? [] : ["Nothing you run can connect to a port of this computer, its own servers included: a test that starts a server and talks to it fails here, whatever the code does. That is not checked, not wrong."]),
    ...(dependencies === undefined
      ? []
      : dependencies === "copied"
        ? ["The code's dependencies are installed. Run the test files that matter to the question, five at most at a time, not everything there is."]
        : [dependencies === "none" ? "Pier knows of no dependencies of this code, and installed none." : "The code's dependencies are not installed here, and cannot be: what needs them does not run, and is not checked."]),
  ].join("\n\n");
}

async function answered(job: ExecJob, place: ExecPlace, ending: Promise<"timed_out" | "aborted">, options: ExecProcessOptions): Promise<ExecAnswer> {
  const { runtime: kind } = job;
  let over: "timed_out" | "aborted" | undefined;
  const cutOff = new AbortController();
  void ending.then((why) => ((over = why), cutOff.abort()));
  const cut = (): ExecAnswer => ({ outcome: over!, ...noSpending() });

  let objects: string | undefined;
  let dependencies: Dependencies | undefined;
  if (job.code !== undefined) {
    objects = await copyExecCode(job.code, place.code);
    if (over !== undefined) return cut();
    dependencies = await copyDependencies(job.code.repo_path, place.code);
    if (over !== undefined) return cut();
  }

  const loaded = await (options.loadDriver ?? loadRuntimeDriver)(kind, place.home);
  const driver = job.account === undefined ? loaded : onClaudeAccount(loaded, job.pierHome, job.account);

  // Before the model begins: from then on it may lead these paths elsewhere.
  const reader = options.reader ?? (await writeReader(kind, place, job.pierHome).catch((error: unknown) => (console.error("Making ready to read its pictures failed:", error), undefined)));
  const transcript = await openTranscript(job.pierHome, job.id).catch(() => undefined);
  const words = lastWords();
  const ended = Promise.withResolvers<TurnOutcome>();
  let session: RuntimeSession | undefined;
  let waiting: NodeJS.Timeout | undefined;
  const reported = { at: 0, summary: undefined as string | null | undefined };
  const tellActivity = (): void => {
    const now = session?.currentActivity?.();
    if (now === undefined || now.lastEventAt === null || (now.summary === reported.summary && now.lastEventAt === reported.at)) return;
    reported.summary = now.summary;
    reported.at = now.lastEventAt;
    void writeHostFile(place, "activity", { summary: now.summary, at: now.lastEventAt }).catch(() => undefined);
  };
  const telling = setInterval(tellActivity, ACTIVITY_EVERY_MS);

  const spent = (): Pick<ExecAnswer, "model" | "usage" | "usageByModel" | "endedAt"> => {
    const usageByModel = session?.usageByModel?.() ?? [];
    const model = usageByModel.length === 1 ? usageByModel[0]!.model : job.model;
    return { ...(model === undefined ? {} : { model }), usage: session?.usage() ?? null, usageByModel, endedAt: new Date().toISOString() };
  };
  const written = (): Pick<ExecAnswer, "output"> => {
    const output = words.said();
    return output === "" ? {} : { output: output.slice(0, PANEL_LIMITS.outputLength) };
  };
  let disposed: Promise<unknown> | undefined;
  /** Waited for once, however often it is asked for: one that does not end would hold up the answer each time. */
  const dispose = (): Promise<unknown> =>
    (disposed ??= Promise.race([session?.dispose().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, DISPOSE_WITHIN_MS).unref())]));

  try {
    const opening = driver.open(
      {
        cwd: place.work,
        env: execSessionEnv(kind, place),
        systemPrompt: aboutThePlace(kind, place, dependencies),
        execSandbox: sandboxOf(job, place, objects),
        ...(job.model === undefined ? {} : { model: job.model }),
        ...(job.effort === undefined ? {} : { effort: job.effort }),
        onSaid: words.heard,
        ...(transcript === undefined ? {} : { onLog: (entry) => transcript.append(entry) }),
      },
      (event) => {
        if (event.kind === "turn_began") clearTimeout(waiting);
        if (event.kind === "exited") ended.resolve({ kind: "failed", failure: "runtime_exited", reason: `${kind} ended before it was done (code ${String(event.code)}).` });
        if (event.kind !== "turn_ended") return;
        const { outcome } = event;
        clearTimeout(waiting);
        // What it left running may give it another turn, whose words are then its last.
        if (outcome.kind === "completed" && (session?.unfinishedTasks() ?? 0) > 0) waiting = setTimeout(() => ended.resolve(outcome), LEFT_RUNNING_MS);
        else ended.resolve(outcome);
      },
    );
    // Cut off while it opens: whatever opens after that is ended.
    const opened = await Promise.race([opening, ending]);
    if (typeof opened === "string") {
      void opening.then((late) => late.dispose()).catch(() => undefined);
      return cut();
    }
    session = opened;
    const accepted = await Promise.race([session.prompt(job.prompt), ending]);
    if (typeof accepted !== "string" && !accepted.accepted) return { outcome: "failed", failure: accepted.code, reason: accepted.reason, ...spent() };
    const outcome = await Promise.race([ended.promise, ending]);
    // What it is writing is told, in one piece, once it has ended: also when it is cut off in the middle of its report.
    const cutShort = typeof outcome === "string";
    const [left] = cutShort || outcome.kind !== "completed" ? await Promise.all([leavePictures({ place, reader, signal: AbortSignal.timeout(DISPOSE_WITHIN_MS) }), cutShort ? dispose() : undefined]) : [];
    await new Promise((resolve) => setImmediate(resolve));
    if (typeof outcome === "string") return { outcome, ...written(), ...spent(), ...left };
    if (outcome.kind === "completed") {
      const answer: ExecAnswer = { outcome: "completed", ...written(), ...spent() };
      return { ...answer, ...(await takePictures({ place, reader, signal: AbortSignal.any([cutOff.signal, AbortSignal.timeout(TAKE_PICTURES_WITHIN_MS)]) })) };
    }
    if (outcome.kind === "aborted") return { outcome: "aborted", ...written(), ...spent(), ...left };
    return {
      outcome: "failed",
      failure: outcome.failure,
      reason: outcome.reason,
      ...(outcome.resetsAt === undefined ? {} : { resetsAt: outcome.resetsAt }),
      ...(outcome.limitType === undefined ? {} : { limitType: outcome.limitType }),
      ...written(),
      ...spent(),
      ...left,
    };
  } finally {
    clearTimeout(waiting);
    clearInterval(telling);
    await dispose();
    await transcript?.flushed();
  }
}
