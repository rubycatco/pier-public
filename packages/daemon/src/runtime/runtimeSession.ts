/**
 * What the daemon needs from an agent runtime, in Pier's own terms.
 *
 * Everything outside this directory talks to these types. Only `oarAdapter.ts`
 * and `oarEvents.ts` know the library behind them, so replacing or upgrading
 * that library stays there.
 */

import type { ClaudeAccountProblem, ClaudeAccountRef, LimitResetOutcome, RunLogEntry, RuntimeCatalogDto, RuntimeUsageDto } from "@pier/shared/protocol";

import type { ExecSandbox } from "./execSandbox.ts";

export const RUNTIME_KINDS = ["claude", "codex", "antigravity", "pi", "kimi", "dsh", "minimax-code", "grok"] as const;
export type RuntimeKind = (typeof RUNTIME_KINDS)[number];
/** The runtimes a daemon runs, to name to a server that asks for another. */
export const RUNTIME_LIST = new Intl.ListFormat("en", { type: "conjunction" }).format(RUNTIME_KINDS);
export const isRuntimeKind = (runtime: string): runtime is RuntimeKind => (RUNTIME_KINDS as readonly string[]).includes(runtime);

export interface OpenSessionOptions {
  /** Directory the agent works in. */
  readonly cwd: string;
  /**
   * More directories it may read and write, on a new session and a continued one alike. Only for runtimes that
   * take them (`PROJECT_CWD_RUNTIMES`): the others refuse to start.
   */
  readonly additionalDirectories?: readonly string[];
  /** Changes to the daemon's own environment for the runtime's processes. A string sets a variable; null removes it. */
  readonly env: Readonly<Record<string, string | null>>;
  /**
   * Pier's instructions, appended to the runtime's own system prompt. Pass the
   * same text when resuming: the runtimes drop a prompt that is not repeated
   * once they compact the conversation.
   */
  readonly systemPrompt: string;
  /** Runtime-native model name; the runtime's default when absent. */
  readonly model?: string;
  /** Runtime-native reasoning effort, such as `high`; the runtime's default when absent. */
  readonly effort?: string;
  /** Continue the conversation of an earlier session, named by its `id`. */
  readonly resume?: string;
  /** With `resume`: in a copy of that conversation under a new id, which the source does not notice (T-2322). */
  readonly fork?: boolean;
  /** With `resume`: the Claude account that session is on, when it is another. Only `onClaudeAccount` takes it, and it forks. */
  readonly resumeAccount?: ClaudeAccountRef;
  /** Told, in order, what the agent is given and what it does: the Run's transcript. */
  readonly onLog?: (entry: RunLogEntry) => void;
  /** Told each piece of text the root agent wrote, whole, and that it used a tool (`null`): its last words can be told from it. */
  readonly onSaid?: (text: string | null) => void;
  /** Told whenever the root agent's one-line activity summary changes. */
  readonly onActivityChanged?: () => void;
  /** `<pierHome>/worktrees/<T-n>` for a Task's session, so paths in its repositories can be shown relative. */
  readonly worktreesRoot?: string;
  /** The Run's own non-DM conversation target (such as `#dev` or `T-27`), when known. */
  readonly visibleTarget?: () => string | undefined;
  /** `T-42` when the session serves a Task. */
  readonly taskRef?: string;
  /**
   * The Run's directory, where its runtime is started in a sandbox of its own that lets its processes signal only
   * each other and change no main checkout of a repository with a Task worktree under `pierHome`
   * (runtime/signalSandbox.ts). Given only where that is possible: on macOS.
   */
  readonly signalSandbox?: { readonly directory: string; readonly pierHome: string };
  /** For a model called with `pier exec`: the sandbox its runtime runs in (runtime/execSandbox.ts). It does not start without. */
  readonly execSandbox?: ExecSandbox;
}

/** What a session's root agent is doing right now in an open turn, and when the runtime last reported in it. */
export interface LiveActivity {
  readonly summary: string | null;
  readonly lastEventAt: number | null;
}

/** How full a session's context is, as its runtime reported for its root agent. */
export interface ContextReading {
  /** Tokens the context holds: what the next request sends again. Null after a compaction, until the next report. */
  readonly tokens: number | null;
  /** The model's context window. */
  readonly window: number;
  /** When the runtime reported it, in epoch milliseconds. */
  readonly at: number;
  /** Reported in the turn at work now, or the last turn when none is: false once a new turn has begun since. */
  readonly thisTurn: boolean;
}

/** Token counts as a runtime reports them. A cache count it did not report is null, never a guessed 0. */
export interface RunUsage {
  /** All input, cache reads and writes included. */
  readonly input: number;
  /** The part of `input` read from the prompt cache. */
  readonly cacheRead: number | null;
  /** The part of `input` written to the prompt cache. */
  readonly cacheWrite: number | null;
  readonly output: number;
}

/** What one model spent, by the runtime's own name for it. */
export interface ModelUsage {
  readonly model: string;
  readonly usage: RunUsage;
}

export type TurnOutcome =
  | { readonly kind: "completed" }
  | { readonly kind: "aborted" }
  /**
   * `failure` is a coarse class such as `auth`, `quota` or `runtime_exited`; `reason` is the runtime's own words.
   * For `quota`, `resetsAt` is when the runtime said the limit resets (an ISO instant, possibly already past) and
   * `limitType` the runtime's name for the limit, where it said so.
   */
  | {
      readonly kind: "failed";
      readonly failure: string;
      readonly reason: string;
      readonly resetsAt?: string;
      readonly limitType?: string;
    };

/** What the root agent is doing, as the runtime last reported it. */
export type SessionState = "idle" | "running" | "compacting";

/** The moments at which a session's state may have changed to one that takes input again, or a turn began. */
export type RuntimeEvent =
  /**
   * A turn ended. `inputIds`, when the runtime names them, are inputs the turn ran (`InputOptions.inputId`). A runtime
   * may leave some out, so one missing from them is not known to have been left for a later turn.
   */
  | { readonly kind: "turn_ended"; readonly outcome: TurnOutcome; readonly inputIds?: readonly string[] }
  /**
   * The runtime reports a turn at work, or took input it had held in its queue (`inputIds`). Also one it began on its
   * own: with input it held for after the turn before, such as input that came as that turn was ending. Reported again
   * during a turn as the runtime sees fit.
   */
  | { readonly kind: "turn_began"; readonly inputIds?: readonly string[] }
  /**
   * The runtime has read input handed into a running turn: it is in the conversation, and a session that resumes it has
   * it too. Only from a runtime whose `InputResult` said it `saysWhenRead`, and only where `turn_began` does not name it.
   */
  | { readonly kind: "input_read"; readonly inputId: string }
  /** Input the runtime or its queue had accepted was dropped without running (`inputId`), for the cause in `outcome`. */
  | { readonly kind: "input_dropped"; readonly outcome: TurnOutcome; readonly inputId?: string }
  | { readonly kind: "compaction_ended" }
  /** The runtime's process ended. A turn that was running ends with it, and no `turn_ended` follows. */
  | { readonly kind: "exited"; readonly code: number | null };

export type InputResult =
  /**
   * The runtime took the input. `landed` says where: a new turn, the running turn, or its queue for after that turn.
   * `adapterQueued` is true when the adapter itself holds the queue entry until it dispatches a prompt carrying it.
   * `saysWhenRead`, for input that joined the running turn: the runtime has not read it yet, and names it once it has
   * (`input_read`, or `turn_began`). Absent, it does not say.
   */
  | {
      readonly accepted: true;
      readonly landed: "new_turn" | "running_turn" | "queued";
      readonly adapterQueued?: boolean;
      readonly saysWhenRead?: boolean;
    }
  /**
   * The runtime did not take the input, and the caller still owns it.
   * `reopenMayHelp` is false when the same input would be refused by a new
   * session too, such as input sent while a turn is running.
   */
  | { readonly accepted: false; readonly code: string; readonly reason: string; readonly reopenMayHelp: boolean };

/** `inputId` names the input, so that a turn's end can say whether it ran it (`turn_ended.inputIds`). */
export interface InputOptions {
  readonly inputId?: string;
}

export interface RuntimeSession {
  /** The runtime's name for this conversation; pass it as `resume` to continue it later. */
  readonly id: string;
  /** Starts a turn. Refused while another turn is running. */
  prompt(input: string, options?: InputOptions): Promise<InputResult>;
  /** Hands over input now: into the running turn, or as a new turn when the session is idle. */
  deliverNow(input: string, options?: InputOptions): Promise<InputResult>;
  /** Hands input into the running turn only: refused when none runs. Absent when the runtime cannot steer (T-1462). */
  steer?(input: string, options?: InputOptions): Promise<InputResult>;
  /** `compacting` while the runtime rewrites its context: input sent then can be lost or can corrupt the rewrite. */
  state(): SessionState;
  /**
   * How many tasks the runtime runs beside its turns have not ended: background commands, subagents,
   * workflow runs. Work the runtime does for its own operation is not counted. A session with any is not idle,
   * even between turns: ending its process would end them too.
   */
  unfinishedTasks(): number;
  /** When the runtime last reported anything at all, in epoch milliseconds: the sign that a running turn is not stuck. */
  lastActivityAt(): number;
  /** What the root agent is doing right now in an open turn, and when the runtime last reported in it. */
  currentActivity?(): LiveActivity;
  /** Totals since this session was opened, or null before the runtime has reported any. */
  usage(): RunUsage | null;
  /**
   * The parts of `usage()` spent by a model the runtime named as its own; empty when it has named none. A driver
   * without the method names none. What no part covers, such as sub-agents' spending, has no known model.
   */
  usageByModel?(): readonly ModelUsage[];
  /**
   * How many tokens the session's context holds, as the runtime last reported for its root agent: what its next
   * request sends again. Null when it cannot say (before any report, right after a compaction, or a runtime that
   * does not report it); a driver without the method never can.
   */
  contextTokens?(): number | null;
  /**
   * How full the session's context is, for people to read (T-1174): the root agent's latest report that named the
   * model's window, so the count is known to be the context. Null before any, or from a driver without the method.
   */
  context?(): ContextReading | null;
  /** Ends the session and its processes. Safe to call more than once. */
  dispose(): Promise<void>;
}

/** A question put to a copy of a conversation, which the runtime discards once it has answered. */
export interface SideQuestionOptions {
  /** The conversation to copy: a session's `id`. */
  readonly sessionId: string;
  /** The directory the conversation was held in. */
  readonly cwd: string;
  readonly question: string;
  /** Changes to the daemon's own environment, as for a session. */
  readonly env: Readonly<Record<string, string | null>>;
  readonly model?: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

/** The answer, or why there is none. `usage` is what the question spent, or null when the runtime did not say. */
export type SideAnswer =
  | { readonly ok: true; readonly answer: string; readonly usage: RunUsage | null }
  | { readonly ok: false; readonly failure: "unsupported" | "timed_out" | "failed"; readonly reason: string; readonly usage: RunUsage | null };

/** One isolated zero-tool, zero-host-MCP, ephemeral panel execution (`panel:start`, T-1229). */
export interface IsolatedPanelOptions {
  /** Empty scratch directory the session alone uses (`<pierHome>/panels/<panelRunId>`). */
  readonly directory: string;
  readonly env: Readonly<Record<string, string | null>>;
  readonly systemPrompt: string;
  readonly prompt: string;
  /** JSON schema the answer must match. */
  readonly outputSchema: Readonly<Record<string, unknown>>;
  readonly model?: string;
  /** For opening the session and answering together. */
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly onLog?: (entry: RunLogEntry) => void;
  readonly onActivity?: (summary: string | null, lastEventAt: number) => void;
  /** Runs credential staging and session opening inside the runtime's login gate (`loginGate.ts`), or once its account is confirmed (`claudeAccounts.ts`). */
  readonly openInLogin?: <T>(open: () => Promise<T>) => Promise<T>;
}

export type IsolatedPanelAnswer =
  | {
      readonly ok: true;
      readonly output: string;
      readonly model?: string;
      readonly usage: RunUsage | null;
      readonly usageByModel: readonly ModelUsage[];
    }
  | {
      readonly ok: false;
      readonly outcome: "failed" | "timed_out" | "aborted" | "unsupported";
      readonly failure?: string;
      readonly reason: string;
      readonly resetsAt?: string;
      readonly limitType?: string;
      readonly model?: string;
      readonly usage: RunUsage | null;
      readonly usageByModel: readonly ModelUsage[];
    };

/** Spend one of the account's limit resets. */
export interface LimitResetOptions {
  /** Names the attempt: the same key again spends nothing more. */
  readonly idempotencyKey: string;
  /** Which reset; absent lets the runtime choose. */
  readonly resetId?: string;
  readonly timeoutMs: number;
}

/** What became of it; `unknown` also when the runtime failed or took too long, since a reset may have been spent. */
export interface LimitResetAnswer {
  readonly outcome: LimitResetOutcome;
  readonly reason?: string;
}

/** The link its owner opens and the code to confirm there. Both are secret while the code can be used: never logged or stored. */
export interface SignInCode {
  readonly verificationUrl: string;
  readonly userCode: string;
  /** How long the code can be used, where the runtime said. */
  readonly expiresInMs?: number;
}

export interface SignInOptions {
  /** Ends the sign-in and the runtime's process for it; the answer is then `cancelled`, or how it had ended by then. */
  readonly signal: AbortSignal;
  readonly onCode: (code: SignInCode) => void;
  /** What the runtime says the owner needs for it. */
  readonly onNote: (note: string) => void;
}

/** How a sign-in ended, by the runtime's word. After a code, only `signed_in` is certain (runtimeLogins.ts). */
export type SignInAnswer =
  | { readonly outcome: "signed_in"; readonly email?: string; readonly plan?: string }
  | { readonly outcome: "failed" | "cancelled"; readonly reason?: string };

/** The account a runtime would use, or why none can be told (`RuntimeDriver.signedIn`). */
export type SignedIn =
  | {
      readonly ok: true;
      /** Tells the account from any other, and says nothing else of it. */
      readonly who: string;
      readonly email?: string;
      readonly organization?: string;
      readonly plan?: string;
    }
  | { readonly ok: false; readonly problem: ClaudeAccountProblem; readonly reason: string };

/** Changes to the daemon's environment for a runtime's process: null takes a variable away. */
type EnvironmentChanges = Readonly<Record<string, string | null>>;

export interface RuntimeDriver {
  /**
   * Opens a session. Events reach `onEvent` in the order the runtime reported them.
   *
   * @throws {RuntimeUnavailableError} when the runtime is not installed or cannot run here.
   * @throws {ResumeTargetMissingError} when `resume` names a conversation the runtime no longer has.
   */
  open(options: OpenSessionOptions, onEvent: (event: RuntimeEvent) => void): Promise<RuntimeSession>;
  /**
   * The models the runtime would run now for this machine's login, each with the efforts it takes,
   * listed as a session in `cwd` would see them. A runtime that is not installed, not logged in or cannot list is
   * `unavailable`; asking that failed in a way that may pass (a timeout, a crash) throws, and the caller keeps the
   * list it had (`runtimeModels.ts`).
   */
  listModels?(cwd: string, env?: EnvironmentChanges): Promise<RuntimeCatalogDto>;
  /**
   * Which account a session started in `cwd` with `env` would use (T-2321), by the runtime's own word, asked now.
   * Absent: Pier runs this runtime on the machine's own sign-in only.
   */
  signedIn?(place: { readonly cwd: string; readonly env: EnvironmentChanges }): Promise<SignedIn>;
  /**
   * Answers one question from a copy of the conversation `sessionId`, without tools, and leaves the
   * conversation itself as it was. Never throws. Absent: the runtime cannot.
   */
  sideQuestion?(options: SideQuestionOptions): Promise<SideAnswer>;
  /**
   * Runs one isolated, zero-tool, zero-host-MCP, ephemeral turn against static material with `outputSchema`
   * (`panel:start`, T-1229). Never throws. Absent or `unsupported` when the runtime cannot guarantee isolation.
   */
  runIsolatedPanel?(options: IsolatedPanelOptions): Promise<IsolatedPanelAnswer>;
  /**
   * How much of its account's limits the runtime has used, as it reports it now, trimmed to fit
   * `RUNTIME_USAGE_LIMITS`. Starts a short-lived process of the runtime's. Never throws. Absent: it cannot say.
   */
  accountUsage?(options: { readonly timeoutMs: number; readonly env?: EnvironmentChanges }): Promise<RuntimeUsageDto>;
  /**
   * Spends one of the account's limit resets. Only on its owner's explicit request: it uses up something of
   * theirs. Never throws. Absent: Pier does not spend this runtime's resets.
   */
  redeemLimitReset?(options: LimitResetOptions): Promise<LimitResetAnswer>;
  /**
   * Signs the runtime on this machine in by a code its owner confirms in a browser anywhere, in place of the account
   * it is signed in to. Only on the owner's explicit request. Never throws. Absent: Pier does not sign this one in.
   */
  signIn?(options: SignInOptions): Promise<SignInAnswer>;
}

export class RuntimeUnavailableError extends Error {
  override readonly name = "RuntimeUnavailableError";
}

/** The runtime refused to open a session for a cause a failed turn would name: `failure` is that class, such as `quota`. */
export class RuntimeRefusedError extends Error {
  override readonly name = "RuntimeRefusedError";
  readonly failure: string;
  constructor(failure: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.failure = failure;
  }
}

export class ResumeTargetMissingError extends Error {
  override readonly name = "ResumeTargetMissingError";
}

export const NO_USAGE: RunUsage = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };

/** A cache count not reported in either is not known in the sum. */
const sumOf = (a: number | null, b: number | null): number | null => (a === null || b === null ? null : a + b);

export const addUsage = (a: RunUsage, b: RunUsage): RunUsage => ({
  input: a.input + b.input,
  cacheRead: sumOf(a.cacheRead, b.cacheRead),
  cacheWrite: sumOf(a.cacheWrite, b.cacheWrite),
  output: a.output + b.output,
});

/** Adds the parts model by model. */
export function addModelUsage(a: readonly ModelUsage[], b: readonly ModelUsage[]): ModelUsage[] {
  const byModel = new Map(a.map((part) => [part.model, part.usage]));
  for (const part of b) {
    const earlier = byModel.get(part.model);
    byModel.set(part.model, earlier === undefined ? part.usage : addUsage(earlier, part.usage));
  }
  return [...byModel].map(([model, usage]) => ({ model, usage }));
}
