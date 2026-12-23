/**
 * Cross-round carry-forward and fail-closed resolution of Task review findings (`open_findings` / `resolved_findings`,
 * T-1229).
 *
 * Plan reviews (`plan_message`, `plan_doc`) share the Task's plan scope and verify resolution against the complete
 * pinned-version plan (`truncated !== true`). Code reviews share `(task_id, repo_key)` and verify resolution only when
 * the full `base..head` diff is untruncated (`diff_truncated === false`). Timeouts, failures, schema/parse errors,
 * truncated material, or omitted prior findings always keep carried-forward findings open.
 *
 * A new finding blocks when it names what it breaks (`PANEL_FINDING_BASES`) and also when it names nothing usable; only
 * one the reviewer marks `none` is recorded instead (T-1595). Recorded findings are kept on the cards alone
 * (`PanelConclusionDto.recorded_findings`), so that `panels.open_findings` holds what is open and nothing else.
 */

import { and, desc, eq, inArray, sql } from "drizzle-orm";

import { REVIEW_NO_BASIS, reviewModelOutputSchema, type ReviewModelOutput } from "@pier/shared/core";
import {
  PANEL_FINDING_BASES,
  PANEL_LIMITS,
  REVIEW_ROUNDS_BEFORE_SCOPE_QUESTION,
  type PanelFindingDto,
  type PanelScopeQuestionDto,
  type PanelSubjectDto,
  type PanelVerdict,
} from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { messages, panels } from "../db/schema.ts";
import { PANEL_CONCLUSION_KEY } from "./materials.ts";

export interface CarriedReviewContext {
  readonly carriedFindings: readonly PanelFindingDto[];
  /** Everything only recorded in this scope so far, oldest first, without its reproduction (its own card has it). */
  readonly recordedFindings: readonly PanelFindingDto[];
  /** Completed reviews in this scope since the last one that passed. */
  readonly roundsSincePass: number;
  readonly nextNumber: number;
  readonly priorHeadCommit?: string | undefined;
}

const numberOf = (finding: PanelFindingDto): number => Number(/^F([1-9]\d{0,5})$/.exec(finding.id)?.[1] ?? 0);

function maxFindingNumber(lists: readonly (readonly PanelFindingDto[] | null | undefined)[]): number {
  let max = 0;
  for (const list of lists) {
    for (const item of list ?? []) max = Math.max(max, numberOf(item));
  }
  return max;
}

/**
 * Loads unresolved findings (`open_findings`) and the highest assigned `F<n>` number from earlier settled reviews in
 * the same scope (`(task_id, plan)` or `(task_id, code, repo_key)`).
 */
export async function loadCarriedFindings(
  executor: DbPool | DbTx,
  taskId: string,
  scope: { readonly kind: "plan" } | { readonly kind: "code"; readonly repoKey: string },
): Promise<CarriedReviewContext> {
  const rows = await executor
    .select({
      status: panels.status,
      verdict: panels.verdict,
      headCommit: panels.headCommit,
      carriedFindings: panels.carriedFindings,
      openFindings: panels.openFindings,
      resolvedFindings: panels.resolvedFindings,
      recordedFindings: sql<readonly PanelFindingDto[] | null>`${messages.metadata} -> ${PANEL_CONCLUSION_KEY}::text -> 'recorded_findings'`,
    })
    .from(panels)
    .leftJoin(messages, eq(messages.id, panels.settledMessageId))
    .where(
      and(
        eq(panels.taskId, taskId),
        eq(panels.kind, "review"),
        inArray(panels.status, ["completed", "failed"]),
        scope.kind === "plan"
          ? inArray(panels.subjectKind, ["plan_message", "plan_doc"])
          : and(eq(panels.subjectKind, "code"), eq(panels.repoKey, scope.repoKey)),
      ),
    )
    .orderBy(desc(panels.settledAt), desc(panels.createdAt));

  let maxNum = 0;
  const recorded = new Map<string, PanelFindingDto>();
  for (const row of rows) {
    maxNum = Math.max(maxNum, maxFindingNumber([row.carriedFindings, row.openFindings, row.resolvedFindings, row.recordedFindings]));
    for (const { id, summary, citation } of row.recordedFindings ?? []) {
      recorded.set(id, { id, summary, ...(citation === undefined ? {} : { citation }), status: "recorded" });
    }
  }
  const completed = rows.filter((row) => row.status === "completed");
  const lastPass = completed.findIndex((row) => row.verdict === "pass");
  const latestWithOpen = rows.find((row) => row.openFindings !== null);
  const carried = (latestWithOpen?.openFindings ?? []).map((finding): PanelFindingDto => ({
    id: finding.id,
    summary: finding.summary,
    ...(finding.repro === undefined || finding.repro === null ? {} : { repro: finding.repro }),
    ...(finding.basis === undefined ? {} : { basis: finding.basis }),
    ...(finding.citation === undefined ? {} : { citation: finding.citation }),
    status: "open",
  }));
  const latestCompleted = completed.find((row) => row.headCommit !== null);

  return {
    carriedFindings: carried,
    recordedFindings: [...recorded.values()].toSorted((a, b) => numberOf(a) - numberOf(b)),
    roundsSincePass: lastPass === -1 ? completed.length : lastPass,
    nextNumber: maxNum + 1,
    ...(latestCompleted?.headCommit === null || latestCompleted?.headCommit === undefined
      ? {}
      : { priorHeadCommit: latestCompleted.headCommit }),
  };
}

/** Whether the static material passed to the reviewer was complete enough to allow clearing prior findings. */
export function isReviewMaterialComplete(subject: PanelSubjectDto): boolean {
  switch (subject.kind) {
    case "plan_message":
    case "plan_doc":
      return subject.truncated !== true;
    case "code":
      return !subject.diff_truncated;
    case "message":
    case "question":
      return true;
  }
}

export interface EvaluatedReview {
  readonly ok: boolean;
  readonly verdict: PanelVerdict;
  readonly summary: string;
  readonly body?: string | undefined;
  readonly failureReason?: string | undefined;
  readonly openFindings: PanelFindingDto[];
  readonly resolvedFindings: PanelFindingDto[];
  /** The latest of what this scope only recorded, this round's included. */
  readonly recordedFindings: PanelFindingDto[];
  readonly scopeQuestion?: PanelScopeQuestionDto | undefined;
}

/** A new finding as the reviewer gave it, placed: recorded only when it says `none`, in so many words. */
function placeNewFinding(added: ReviewModelOutput["new_findings"][number], id: string): PanelFindingDto {
  const repro = added.repro === null || added.repro === "" ? {} : { repro: added.repro };
  const citation = added.citation.slice(0, PANEL_LIMITS.findingEvidenceLength);
  const cited = citation === "" ? {} : { citation };
  if (added.basis === REVIEW_NO_BASIS) return { id, summary: added.summary, ...repro, ...cited, status: "recorded" };
  const basis = PANEL_FINDING_BASES.find((each) => each === added.basis);
  if (basis === undefined || citation === "") {
    return { id, summary: added.summary, ...repro, status: "open", evidence: "Counted as blocking: the reviewer named no valid basis with a citation." };
  }
  return { id, summary: added.summary, ...repro, basis, ...cited, status: "open" };
}

function keepAllCarriedOpen(
  carriedFindings: readonly PanelFindingDto[],
  note: string,
): PanelFindingDto[] {
  return carriedFindings.map((prior) => ({
    ...prior,
    status: "open",
    evidence: note,
  }));
}

/**
 * Evaluates a review run's raw output against `reviewModelOutputSchema` and the fail-closed carry-forward rules.
 */
export function evaluateReviewRound(input: {
  readonly subject: PanelSubjectDto;
  readonly carriedFindings: readonly PanelFindingDto[];
  readonly nextFindingNumber: number;
  readonly recordedFindings: readonly PanelFindingDto[];
  /** Completed reviews in this scope since the last `pass`, without this one. */
  readonly roundsSincePass: number;
  /** Whom to ask about the scope when round after round finds new blocking problems. */
  readonly askAboutScope: string;
  readonly runCompleted: boolean;
  readonly rawOutput?: string | undefined;
  readonly runFailureReason?: string | undefined;
}): EvaluatedReview {
  const materialComplete = isReviewMaterialComplete(input.subject);

  if (!input.runCompleted || input.rawOutput === undefined) {
    const reason = input.runFailureReason ?? "The review runtime did not complete.";
    return {
      ok: false,
      verdict: "error",
      summary: `Headless review failed: ${reason.split("\n")[0]?.slice(0, 200) ?? reason}`,
      failureReason: reason,
      openFindings: keepAllCarriedOpen(
        input.carriedFindings,
        "Kept open because this review round did not complete.",
      ),
      resolvedFindings: [],
      recordedFindings: [],
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(input.rawOutput);
  } catch {
    const reason = "Reviewer returned malformed JSON instead of matching the review output schema.";
    return {
      ok: false,
      verdict: "error",
      summary: `Headless review failed: ${reason}`,
      failureReason: reason,
      openFindings: keepAllCarriedOpen(
        input.carriedFindings,
        "Kept open because the reviewer output could not be parsed.",
      ),
      resolvedFindings: [],
      recordedFindings: [],
    };
  }

  const checked = reviewModelOutputSchema.safeParse(parsedJson);
  if (!checked.success) {
    const issue = checked.error.issues[0]?.message ?? "schema validation failed";
    const reason = `Reviewer output did not match the review schema (${issue}).`;
    return {
      ok: false,
      verdict: "error",
      summary: `Headless review failed: ${reason}`,
      failureReason: reason,
      openFindings: keepAllCarriedOpen(
        input.carriedFindings,
        "Kept open because the reviewer output failed schema validation.",
      ),
      resolvedFindings: [],
      recordedFindings: [],
    };
  }

  const output: ReviewModelOutput = checked.data;
  const reportedById = new Map(output.prior_findings.map((item) => [item.id, item]));
  const openFindings: PanelFindingDto[] = [];
  const resolvedFindings: PanelFindingDto[] = [];

  for (const prior of input.carriedFindings) {
    const reported = reportedById.get(prior.id);
    if (!materialComplete) {
      openFindings.push({
        ...prior,
        status: "open",
        evidence:
          input.subject.kind === "code"
            ? "Kept open because the full base..head diff was truncated."
            : "Kept open because the pinned plan text was truncated.",
      });
      continue;
    }
    if (reported === undefined) {
      openFindings.push({
        ...prior,
        status: "open",
        evidence: "Kept open because the reviewer omitted this prior finding.",
      });
      continue;
    }
    const evidence = reported.evidence.trim();
    if (reported.status === "resolved" && evidence !== "") {
      resolvedFindings.push({
        ...prior,
        status: "resolved",
        evidence,
      });
    } else {
      openFindings.push({
        ...prior,
        status: "open",
        evidence:
          evidence !== ""
            ? evidence
            : reported.status === "resolved"
              ? "Kept open because the reviewer marked it resolved without citing evidence."
              : "Still open.",
      });
    }
  }

  let nextNum = input.nextFindingNumber;
  let newOpen = 0;
  const newRecorded: PanelFindingDto[] = [];
  for (const added of output.new_findings) {
    const finding = placeNewFinding(added, `F${nextNum}`);
    if (finding.status === "recorded") {
      newRecorded.push(finding);
    } else {
      if (openFindings.length >= PANEL_LIMITS.maxFindings * 2) continue;
      openFindings.push(finding);
      newOpen += 1;
    }
    nextNum += 1;
  }
  const recordedFindings = [...input.recordedFindings, ...newRecorded].slice(-PANEL_LIMITS.maxRecordedFindings);

  // A reviewer that says `findings` and lists none is not taken for a pass; one whose findings were all recorded is.
  const nothingBlocks = output.verdict === "pass" || newRecorded.length > 0;
  const verdict: PanelVerdict = openFindings.length === 0 && materialComplete && nothingBlocks ? "pass" : "findings";

  const round = input.roundsSincePass + 1;
  const scopeQuestion: PanelScopeQuestionDto | undefined =
    newOpen > 0 && round >= REVIEW_ROUNDS_BEFORE_SCOPE_QUESTION ? { round, ask: input.askAboutScope } : undefined;

  const counts = [
    verdict === "pass" ? "Pass" : `${openFindings.length} open ${openFindings.length === 1 ? "finding" : "findings"}`,
    ...(recordedFindings.length === 0 ? [] : [`${recordedFindings.length} recorded, not blocking`]),
  ].join(", ");
  const summary = `${counts}${materialComplete ? "" : " (material truncated)"} — ${
    scopeQuestion === undefined ? "" : `Round ${round} still found new blocking problems: ask ${scopeQuestion.ask} about the scope before fixing more. `
  }${output.summary}`;

  return {
    ok: true,
    verdict,
    summary: summary.slice(0, PANEL_LIMITS.summaryLength),
    body: output.body,
    openFindings,
    resolvedFindings,
    recordedFindings,
    ...(scopeQuestion === undefined ? {} : { scopeQuestion }),
  };
}
