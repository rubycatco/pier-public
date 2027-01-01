/**
 * What the card of a settled review or call of models (`MessageDto.panel`, T-1229) says, apart from how it looks (T-1231):
 * what the models read, what they were not given, and how each one ended.
 */

import {
  parseRef,
  type PanelConclusionDto,
  type PanelFindingBasis,
  type PanelFindingStatus,
  type PanelModelRunDto,
  type PanelRunStatus,
  type PanelSubjectDto,
  type PanelVerdict,
} from "@pier/shared/protocol";

import { hashForDoc, hashForRef, hashForTarget } from "../routeHash.ts";

/** A Pier reference in the card's source line, opened where references open. */
export interface SourceRef {
  readonly kind: "target" | "doc";
  /** `#general:12`, `T-42:5`, `D-12`. */
  readonly ref: string;
  /** What is shown, when it says more than the reference (`D-12 v3`). */
  readonly text: string;
}

export interface SourceView {
  /** What it was: a `Plan`, a `Diff`, the `Code` an executor looked at. */
  readonly lead: string;
  readonly ref?: SourceRef | undefined;
  /** Plain parts after it: `rubycatco/pier`, `abc1234..def5678`, `PR #81`, `against main`. */
  readonly parts: readonly string[];
  /** The channel's guide the models were given, pinned to its version. */
  readonly guide?: SourceRef | undefined;
  /** What the models were told they could not see: said in amber. */
  readonly warnings: readonly string[];
  /** What the result cannot be taken for: small neutral chips. */
  readonly limits: readonly string[];
  readonly unfetched: readonly string[];
}

export type BadgeTone = "emerald" | "amber" | "neutral" | "active";

export interface Badge {
  readonly label: string;
  readonly tone: BadgeTone;
}

export const FINDING_TONE = {
  open: "amber",
  resolved: "emerald",
  recorded: "neutral",
} as const satisfies Record<PanelFindingStatus, BadgeTone>;

export const FINDING_BASIS = {
  task: "Task requirement",
  regression: "Regression",
  rule: "Project rule",
  safety: "Safety",
} as const satisfies Record<PanelFindingBasis, string>;

/**
 * The card gives the scope question its own line. Remove only the sentence inserted after the counts by findings.ts. Empty for
 * one executor alone: how it ended is all it would say, and that stands beside its name.
 */
export function cardSummary({ kind, summary, scope_question, models }: Pick<PanelConclusionDto, "kind" | "summary" | "scope_question"> & { readonly models: readonly unknown[] }): string {
  if (kind === "exec" && models.length === 1) return "";
  if (kind !== "review" || scope_question === undefined) return summary;
  const { round, ask } = scope_question;
  const reminder = ` — Round ${round} still found new blocking problems: ask ${ask} about the scope before fixing more.`;
  const separator = summary.indexOf(" — ");
  return separator >= 0 && summary.startsWith(reminder, separator) ? summary.replace(reminder, " —") : summary;
}

/** Where a reference in the source line opens: a Doc's page, or the message in its conversation. */
export function sourceHref(source: SourceRef, viewer: string): string {
  if (source.kind === "doc") return hashForDoc(source.ref);
  const parsed = parseRef(source.ref);
  return (parsed === undefined ? undefined : hashForRef(parsed, viewer)) ?? hashForTarget(source.ref);
}

/** A commit as it is read in a line: its first seven characters. */
export function shortSha(sha: string): string {
  return /^[0-9a-f]{8,}$/i.test(sha) ? sha.slice(0, 7) : sha;
}

/** What the models read, where it came from, and the honest limits of what they read. */
export function sourceView(kind: PanelConclusionDto["kind"], subject: PanelSubjectDto): SourceView {
  const guide: SourceRef | undefined =
    subject.guide == null ? undefined : { kind: "doc", ref: subject.guide.doc, text: `${subject.guide.doc} v${subject.guide.version}` };
  const unfetched = subject.unfetched_urls ?? [];
  const advisory = kind === "review" ? ["Advisory only"] : [];
  switch (subject.kind) {
    case "plan_message":
      return {
        lead: "Plan",
        ref: { kind: "target", ref: subject.source_ref, text: subject.source_ref },
        parts: [],
        guide,
        warnings: subject.truncated === true ? ["Plan truncated: the reviewer read only its beginning."] : [],
        limits: advisory,
        unfetched,
      };
    case "plan_doc":
      return {
        lead: "Plan",
        ref: { kind: "doc", ref: subject.doc_ref, text: `${subject.doc_ref} v${subject.doc_version}` },
        parts: [],
        guide,
        warnings: subject.truncated === true ? ["Plan truncated: the reviewer read only its beginning."] : [],
        limits: advisory,
        unfetched,
      };
    case "code": {
      const parts = [subject.repo, `${shortSha(subject.base_commit)}..${shortSha(subject.head_commit)}`];
      if (subject.pr_number != null) parts.push(`PR #${subject.pr_number}`);
      if (subject.base_ref != null && subject.base_ref !== "") parts.push(`against ${subject.base_ref}`);
      if (subject.prior_commit != null) parts.push(`last reviewed at ${shortSha(subject.prior_commit)}`);
      return {
        lead: "Diff",
        parts,
        guide,
        warnings: subject.diff_truncated ? ["Diff truncated: the reviewer read only part of the change."] : [],
        limits: ["Static diff", "Tests not executed", ...advisory],
        unfetched,
      };
    }
    case "exec": {
      const { code, not_given: notGiven } = subject;
      const parts = code === undefined ? [] : [code.repo, shortSha(code.commit)];
      if (code?.pr_number !== undefined) parts.push(`PR #${code.pr_number}`);
      if (code?.prior_commit !== undefined) parts.push(`last looked at ${shortSha(code.prior_commit)}`);
      return {
        lead: code === undefined ? "No code" : "Code",
        parts,
        guide,
        warnings: notGiven.map(({ ref, reason, names }) => `Not given${names === undefined ? "" : ` to ${names.join(", ")}`}: ${ref}, as ${reason}.`),
        limits: [],
        unfetched,
      };
    }
  }
}

/** The verdict at the head of a card: a review's, or a call's when it failed. */
export function cardBadge(panel: Pick<PanelConclusionDto, "kind" | "status" | "verdict">): Badge | undefined {
  if (panel.kind === "review") return verdictBadge(panel.verdict ?? (panel.status === "failed" ? "error" : undefined));
  return panel.status === "failed" ? { label: "Failed", tone: "amber" } : undefined;
}

function verdictBadge(verdict: PanelVerdict | undefined): Badge | undefined {
  switch (verdict) {
    case "pass":
      return { label: "Pass", tone: "emerald" };
    case "findings":
      return { label: "Findings", tone: "amber" };
    case "error":
      return { label: "Error", tone: "amber" };
    case undefined:
      return undefined;
  }
}

/** How a model's run ended, when that is not simply done. */
export function runStatusBadge(status: PanelRunStatus): Badge | undefined {
  switch (status) {
    case "completed":
      return undefined;
    case "running":
      return { label: "Running", tone: "active" };
    case "failed":
      return { label: "Failed", tone: "amber" };
    case "timed_out":
      return { label: "Timed out", tone: "amber" };
    case "aborted":
      return { label: "Stopped", tone: "neutral" };
    case "unavailable":
      return { label: "Unavailable", tone: "neutral" };
  }
}

/** Why a model gave no answer, never left out: its own reason, or what its status says. */
export function absenceReason(run: Pick<PanelModelRunDto, "status" | "reason">): string | undefined {
  if (run.status === "completed") return undefined;
  const reason = run.reason?.trim();
  if (reason !== undefined && reason !== "") return reason;
  switch (run.status) {
    case "running":
      return "Still running when the card was written.";
    case "failed":
      return "It failed without saying why.";
    case "timed_out":
      return "It ran out of time before answering.";
    case "aborted":
      return "It was stopped before answering.";
    case "unavailable":
      return "No computer could run it.";
  }
}

/** What the card is called in its header and in screen readers. */
export function cardTitle(panel: Pick<PanelConclusionDto, "kind" | "trigger" | "subject"> & { readonly models: readonly unknown[] }): string {
  if (panel.subject.kind === "exec") return panel.models.length === 1 ? "Executor" : "Executors";
  const what = panel.subject.kind === "code" ? "Code review" : "Plan review";
  return panel.trigger === "pr" ? `${what} of a new pull request` : what;
}
