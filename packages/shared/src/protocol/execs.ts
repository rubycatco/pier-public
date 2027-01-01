/**
 * `pier exec` (T-2544): an agent's session calls in up to three models once, each named in full, to look at something and
 * report. They are no members: they have tools and a checkout of their own to run them in, no key to read Pier with, and what
 * they are given is picked by the server. One call is one panel of kind `exec` (panels.ts); all its reports come back in one
 * event in the conversation it was called from, which wakes the agent that called.
 */

import type { ClaudeAccountRef } from "./claudeAccounts.ts";

/** A daemon that names this in `runner:ready.features` answers `exec:code_request` and runs `exec:start`. */
export const EXEC_FEATURE = "exec";

/** What one call may hold; lengths in characters. */
export const EXEC_LIMITS = {
  names: 3,
  /** At once on one computer. */
  perComputer: 3,
  nameLength: 200,
  askLength: 8_000,
  with: 20,
  withLength: 40_000,
  /** What was said last where it is called from. */
  talkLength: 8_000,
  /** The Docs, Tasks and messages the ask and the Task name, unless `--with` names them. */
  mentions: 6,
  mentionLength: 6_000,
  /** The Doc it is called from. */
  docLength: 100_000,
  reportLength: 12_000,
  pictures: 8,
  pictureBytes: 5 * 1024 * 1024,
  changedFiles: 200,
  promptLength: 120_000,
  files: 40,
  runMs: 30 * 60_000,
  /** How long the daemon has to hand over what one wrote by the time it was stopped. */
  stopGraceMs: 15_000,
  /** How long after `runMs` the server stops waiting: that, and the way there and back. */
  settleGraceMs: 30_000,
  /** The pictures one hands over with its report, each of at most `pictureBytes`. */
  madePictures: 4,
  /** How long its report waits at most for those to be sent, and never past `runMs`. */
  madePicturesMs: 60_000,
} as const;

/** What the first bytes of a picture say it is, of the kinds an executor may hand over; undefined for anything else, whatever it is called. */
export function madePictureMime(head: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | undefined {
  const has = (at: number, bytes: readonly number[]): boolean => bytes.every((byte, index) => head[at + index] === byte);
  if (has(0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (has(0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  // "RIFF", its length, "WEBP".
  return has(0, [0x52, 0x49, 0x46, 0x46]) && has(8, [0x57, 0x45, 0x42, 0x50]) ? "image/webp" : undefined;
}

/** Those that may be given whatever the agent that calls them may pass on. Any other only what its computer's owner lists. */
export const EXEC_TRUSTED_RUNTIMES: readonly string[] = ["claude", "codex"];

/**
 * One source of which another runtime may be given material and code, as the computer's owner lists it in
 * `<pierHome>/exec-repos.json`: `{ "grok": [{ "repo": "webapp", "key": "acme/webapp", "channels": ["#webapp"] }] }`.
 */
export interface ExecSourceDto {
  /** The `repo` label of the Tasks it may read. */
  readonly repo: string;
  /** Which repository that is, by its remote: `owner/name`. The daemon checks the code by it, never by its label. */
  readonly key: string;
  /** The channels whose talk, Docs and Tasks it may read, as `#name`. */
  readonly channels: readonly string[];
}

/** How many of those a computer reports for one runtime at most. */
export const EXEC_SOURCES_LIMIT = 50;

/** In a runtime's catalog on a computer that can run it for `pier exec`. */
export interface RuntimeExecDto {
  /** For a runtime not in `EXEC_TRUSTED_RUNTIMES`; none when absent. */
  readonly sources?: readonly ExecSourceDto[] | undefined;
}

/** `POST /api/execs`, from an agent's session. */
export interface ExecRequestBody {
  /** The full names of the models to call, such as `codex-gpt-6.3-astra-xhigh`, or names that the channel's guide gives: `GET /api/execs` lists both. */
  readonly names: readonly string[];
  readonly ask: string;
  /** What to give them besides: `T-9`, `T-9:5`, `D-12`, `#general:12`. */
  readonly with?: readonly string[] | undefined;
  /** The result of an earlier call (`T-42:21`), to be looked at again. */
  readonly follow?: string | undefined;
  /** The repository to look at, by its name. The Task's own when absent. */
  readonly repo?: string | undefined;
  readonly commit?: string | undefined;
  readonly pr?: number | undefined;
  /** Sending the same key again returns the first call and starts nothing more. */
  readonly idempotency_key?: string | undefined;
}

/** An executor that the guide of a channel gives a name of its own, in a code block of the language `executors`. */
export interface NamedExecutorDto {
  /** Such as `reviewer`. */
  readonly name: string;
  /** The full name of the model it stands for. */
  readonly model: string;
  /** The Docs it works by, such as `D-12`. */
  readonly with: readonly string[];
}

/** Those of a call that were called by such a name, as the guide had them then. */
export interface ExecNamedDto {
  readonly guide: { readonly doc: string; readonly version: number };
  readonly executors: readonly NamedExecutorDto[];
}

/** The name an executor was called by, by the full name of its model; undefined when it was called by that. */
export const calledAs = (model: string | null | undefined, named: ExecNamedDto | undefined): string | undefined => named?.executors.find((executor) => executor.model === model)?.name;

/** How an executor is told of in a sentence: `reviewer (codex-gpt-6.3-astra-xhigh)`, or by its full name alone. */
export function executorCalled(model: string, named: ExecNamedDto | undefined): string {
  const name = calledAs(model, named);
  return name === undefined ? model : `${name} (${model})`;
}

export interface ExecCallDto {
  readonly id: string;
  /** The line that records the call (`T-42:17`): `pier exec --stop` takes it. */
  readonly line: string;
  /** The full names of their models. */
  readonly names: readonly string[];
  readonly named?: ExecNamedDto | undefined;
  readonly computer: string;
  readonly code?: ExecCodeDto | undefined;
  /** What was asked for, or belongs there, and one or all of them were not given. */
  readonly not_given: readonly ExecNotGivenDto[];
  readonly deadline_at: string;
}

export interface ExecResponse {
  readonly exec: ExecCallDto;
  readonly replayed?: true | undefined;
}

/** `POST /api/execs/stop`. */
export interface ExecStopBody {
  readonly line: string;
}

export interface ExecStopResponse {
  readonly line: string;
  /** How many were still at work. */
  readonly stopped: number;
}

/** A model that can be called by its full name. */
export interface ExecNameDto {
  readonly name: string;
  readonly runtime: string;
  /** The computers it can run on now, by name. */
  readonly computers: readonly string[];
}

/** `GET /api/execs`. */
export interface ExecNamesResponse {
  readonly names: readonly ExecNameDto[];
  /** What the guide names where the asking session is; absent when it names nobody, or no session asks. */
  readonly guide?: ExecGuideDto | undefined;
}

export interface ExecGuideDto {
  readonly doc: string;
  /** `computers`: where its model can run now. */
  readonly executors: readonly (NamedExecutorDto & { readonly computers: readonly string[] })[];
  /** Lines there that name nobody, and why. */
  readonly problems: readonly string[];
}

/** The code a call looks at. */
export interface ExecCodeDto {
  /** `owner/name`, or the repository's own name where it has no remote. */
  readonly repo: string;
  readonly commit: string;
  /** The commit the earlier call looked at, when this one follows it and that commit is still there. */
  readonly prior_commit?: string | undefined;
  readonly pr_number?: number | undefined;
  /** Files changed in the worktree and not committed, which they do not see. */
  readonly uncommitted?: number | undefined;
}

export interface ExecNotGivenDto {
  /** `T-9:5`, `D-12`, or a picture by its file name. */
  readonly ref: string;
  readonly reason: string;
  /** The names it was kept from; all of them when absent. */
  readonly names?: readonly string[] | undefined;
}

export interface ExecMaterialDto {
  readonly ref: string;
  /** Of a Doc: the version that was read. */
  readonly version?: number | undefined;
  /** Not all of it fitted. */
  readonly cut?: true | undefined;
}

export interface ExecPictureDto {
  /** The attachment's id. */
  readonly id: string;
  readonly name: string;
  readonly mime: string;
  /** The names it was kept from. */
  readonly not_for?: readonly string[] | undefined;
}

/** What a piece of material is of: what it is weighed by, now and when a report made with it is passed on. */
export type ExecOriginDto =
  | ExecPlaceDto
  | { /** The repository whose code it tells of, by its remote (`ExecCodeDto.repo`). */ readonly code: string }
  | { /** The card of a review by `pier task review`: not all that was read for it is recorded. */ readonly review: string };

export interface ExecPlaceDto {
  /** The conversation its Home is; null when it belongs to none. */
  readonly home: string | null;
  /** The `repo` label of the Task it is of: null when that Task has none, absent when it is of no Task. */
  readonly repo?: string | null | undefined;
}

/** What `panels.subject` holds for a call. */
export interface ExecSubjectDto {
  readonly kind: "exec";
  readonly ask: string;
  readonly code?: ExecCodeDto | undefined;
  readonly materials: readonly ExecMaterialDto[];
  readonly not_given: readonly ExecNotGivenDto[];
  readonly pictures?: readonly ExecPictureDto[] | undefined;
  /** The earlier call it follows: where its result is. */
  readonly follows?: string | undefined;
  readonly named?: ExecNamedDto | undefined;
  /** Of everything any of them was given, the code and the followed reports' own included. */
  readonly origins: readonly ExecOriginDto[];
  readonly guide?: { readonly doc: string; readonly version: number } | null | undefined;
  readonly unfetched_urls?: undefined;
}

// --- Server <-> Daemon frames ---

/** Which commit of which repository a call is to look at: asked before the call is recorded. */
export interface ExecCodeRequestFrame {
  readonly type: "exec:code_request";
  readonly request_id: string;
  /** Each has to be allowed the repository that is really there (`ExecSourceDto.key`). */
  readonly runtimes: readonly string[];
  /** The repository as `task-repos.json` lists it, or where a worktree of it was made from. */
  readonly repo: { readonly name: string } | { readonly path: string };
  /** The Task's worktree: its last commit counts, unless `commit` or `pr` says another. */
  readonly worktree_path?: string | undefined;
  /** A commit or ref. With neither this, `pr` nor a worktree, the newest of the default branch. */
  readonly commit?: string | undefined;
  readonly pr?: number | undefined;
  readonly prior_commit?: string | undefined;
}

/** `refused`: one of the runtimes may not see that repository. */
export const EXEC_CODE_OUTCOMES = ["ok", "refused", "missing_commit", "invalid_repo"] as const;
export type ExecCodeOutcome = (typeof EXEC_CODE_OUTCOMES)[number];

export interface ExecCodeFrame {
  readonly type: "exec:code";
  readonly request_id: string;
  readonly outcome: ExecCodeOutcome;
  readonly reason?: string | undefined;
  readonly repo_key?: string | undefined;
  readonly repo_path?: string | undefined;
  readonly commit?: string | undefined;
  readonly uncommitted?: number | undefined;
  /** Whether `prior_commit` is still there; absent when none was asked about. */
  readonly prior_found?: boolean | undefined;
  /** What changed from it, at most `EXEC_LIMITS.changedFiles`, as `git diff --name-status` writes it. */
  readonly changed_files?: readonly string[] | undefined;
}

export interface ExecFileDto {
  /** Its name in the run's `materials/`, such as `01-D-12.md`. */
  readonly name: string;
  readonly text: string;
}

/** Runs one model once, with tools, in a directory and a sandbox of its own. It answers with `panel:answer`. */
export interface ExecStartFrame {
  readonly type: "exec:start";
  readonly panel_run_id: string;
  readonly panel_id: string;
  readonly runtime: string;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly claude_account?: ClaudeAccountRef | undefined;
  readonly prompt: string;
  readonly files: readonly ExecFileDto[];
  /** `GET /api/runner/execs/<panel_run_id>/pictures/<id>` gives each, by the computer's own key. */
  readonly pictures: readonly { readonly id: string; readonly name: string; readonly mime: string }[];
  readonly code?: { readonly repo_path: string; readonly repo_key: string; readonly commit: string; readonly prior_commit?: string | undefined } | undefined;
  readonly timeout_ms: number;
}
