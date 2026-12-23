/**
 * What the card of a `pier consult` holds (T-1386). The command and channels' advisors are retired (T-1554): nothing
 * writes these any more, and the cards written before still show the question, each answer and what it spent.
 */

import type { PanelModelRunDto } from "./panels.ts";

/** What `panels.subject` holds for a consult: the question as asked, never the files' text. */
export interface ConsultSubjectDto {
  readonly kind: "question";
  /** `#name` of the channel whose advisors were asked. */
  readonly channel: string;
  readonly question: string;
  /** Names and lengths of the files sent with it. */
  readonly files?: readonly { readonly name: string; readonly length: number }[] | undefined;
  /** The advisors asked, as they were set then; `panel_runs.ordinal` is the index here. */
  readonly advisors: readonly {
    readonly id: string;
    readonly name: string;
    readonly runtime: string;
    readonly model: string | null;
    readonly effort: string | null;
  }[];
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
function tokenCount(count: number): string {
  if (count < 1_000) return String(count);
  const thousands = count / 1_000;
  return thousands < 100 ? `${thousands.toFixed(1).replace(/\.0$/, "")}k` : `${Math.round(thousands)}k`;
}

function seconds(run: Pick<PanelModelRunDto, "started_at" | "ended_at">): string {
  if (run.ended_at === null) return "";
  return `, ${Math.max(0, Math.round((Date.parse(run.ended_at) - Date.parse(run.started_at)) / 1_000))} s`;
}

/**
 * One advisor's answer in a line, for the consult's card:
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
