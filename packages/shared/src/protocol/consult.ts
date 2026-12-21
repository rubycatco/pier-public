/**
 * `pier consult` (T-1386): an agent asks one or more of its channel's advisors, other models running isolated with no
 * tools and nothing of Pier but the agent's text, for a second opinion. Advisors are set per channel by the owner
 * (`PATCH /api/channels/:name` with `advisors`); a consult is a panel of kind `consult` (protocol/panels.ts).
 */

import type { IsolatedPanelRuntime, PanelModelRunDto } from "./panels.ts";

/** One advisor of a channel: a runtime with an optional model and effort, under a name agents ask it by. */
export interface ChannelAdvisorDto {
  /** Stays the same when the advisor is renamed or changed, so its open session is found again. */
  readonly id: string;
  /** Lower-case letters, digits and `-`, unique in the channel (`ADVISOR_NAME_PATTERN`). */
  readonly name: string;
  readonly runtime: IsolatedPanelRuntime;
  /** As an agent's `model`; null runs the machine's default. */
  readonly model: string | null;
  /** As an agent's `effort`; null runs the runtime's default. */
  readonly effort: string | null;
}

/** An advisor as the owner sets it: without `id` it is a new one, without `name` it is named for its runtime and model. */
export interface ChannelAdvisorInput {
  readonly id?: string | undefined;
  readonly name?: string | undefined;
  readonly runtime: string;
  readonly model?: string | null | undefined;
  readonly effort?: string | null | undefined;
}

/** `PATCH /api/channels/:name` with `advisors`: the whole list, in order; the first is the one asked by default. */
export interface ChannelAdvisorsBody {
  readonly advisors: readonly ChannelAdvisorInput[];
}

export interface ChannelAdvisorsResponse {
  /** `#name`. */
  readonly channel: string;
  readonly advisors: readonly ChannelAdvisorDto[];
}

export const ADVISOR_NAME_PATTERN = "^[a-z0-9][a-z0-9-]{0,23}$";

/** One file the CLI read for the advisor: sent with the question, never stored. */
export interface ConsultFileDto {
  /** As the agent named it, such as `plan.md`. */
  readonly name: string;
  readonly text: string;
}

/** `POST /api/consult`, from an agent's Run only: the Run's conversation decides the channel and so the advisors. */
export interface ConsultRequestBody {
  readonly question: string;
  readonly files?: readonly ConsultFileDto[] | undefined;
  /** Advisors to ask by name; absent asks the channel's first. */
  readonly advisors?: readonly string[] | undefined;
  /** Asks every advisor of the channel, each blind to the others. */
  readonly all?: boolean | undefined;
  /** Opens new sessions instead of continuing the advisors' last ones. */
  readonly new?: boolean | undefined;
  /** Sending the same key again returns the first consult and starts nothing more. */
  readonly idempotency_key?: string | undefined;
}

/** What `panels.subject` holds for a consult: the question as asked, never the files' text. */
export interface ConsultSubjectDto {
  readonly kind: "question";
  /** `#name` of the channel whose advisors were asked. */
  readonly channel: string;
  readonly question: string;
  /** Names and lengths of the files sent with it. */
  readonly files?: readonly { readonly name: string; readonly length: number }[] | undefined;
  /** The advisors asked, as they were set then; `panel_runs.ordinal` is the index here. */
  readonly advisors: readonly ChannelAdvisorDto[];
  /** The agent asked for new sessions (`--new`). */
  readonly fresh?: boolean | undefined;
  /** Never set: advisors read no channel guide and no URL, only what the agent sent. */
  readonly guide?: null | undefined;
  readonly unfetched_urls?: undefined;
}

/** A consult answer's session: 1 for a new one, n for its nth answer; `note` says why one was not continued. */
export interface ConsultSessionDto {
  readonly turn: number;
  readonly note?: string | undefined;
}

/** `41.2k`. */
export function tokenCount(count: number): string {
  if (count < 1_000) return String(count);
  const thousands = count / 1_000;
  return thousands < 100 ? `${thousands.toFixed(1).replace(/\.0$/, "")}k` : `${Math.round(thousands)}k`;
}

function seconds(run: Pick<PanelModelRunDto, "started_at" | "ended_at">): string {
  if (run.ended_at === null) return "";
  return `, ${Math.max(0, Math.round((Date.parse(run.ended_at) - Date.parse(run.started_at)) / 1_000))} s`;
}

/**
 * One advisor's answer in a line, for the consult's event and `pier consult`:
 * `codex-astra (codex · gpt-6.3-astra · high), same session, answer 2: 41.2k in (39.8k from cache), 1.3k out, 52 s`.
 */
export function consultRunLine(run: PanelModelRunDto): string {
  const settings = [run.runtime, run.model ?? "default model", ...(run.effort === null || run.effort === undefined ? [] : [run.effort])].join(" · ");
  const who = `${run.advisor ?? run.runtime} (${settings})`;
  if (run.status !== "completed") {
    return `${who}: ${run.status.replaceAll("_", " ")}${run.reason == null || run.reason === "" ? "" : ` (${run.reason.split("\n")[0]})`}`;
  }
  const session =
    run.session === null || run.session === undefined
      ? ""
      : run.session.turn === 1
        ? `, new session${run.session.note === undefined ? "" : ` (${run.session.note})`}`
        : `, same session, answer ${run.session.turn}`;
  const tokens = run.tokens;
  const spent =
    tokens === null || tokens === undefined
      ? "tokens not reported"
      : [
          `${tokens.input === null ? "?" : tokenCount(tokens.input)} in${tokens.cache_read === null || tokens.cache_read === 0 ? "" : ` (${tokenCount(tokens.cache_read)} from cache)`}`,
          `${tokens.output === null ? "?" : tokenCount(tokens.output)} out`,
        ].join(", ");
  return `${who}${session}: ${spent}${seconds(run)}`;
}
