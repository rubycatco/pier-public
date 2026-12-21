/**
 * Cross-round carry-forward and fail-closed resolution of Task review findings (`open_findings` / `resolved_findings`,
 * T-1229).
 *
 * Plan reviews (`plan_message`, `plan_doc`) share the Task's plan scope and verify resolution against the complete
 * pinned-version plan (`truncated !== true`). Code reviews share `(task_id, repo_key)` and verify resolution only when
 * the full `base..head` diff is untruncated (`diff_truncated === false`). Timeouts, failures, schema/parse errors,
 * truncated material, or omitted prior findings always keep carried-forward findings open.
 */

import { and, desc, eq, inArray } from "drizzle-orm";

import { reviewModelOutputSchema, type ReviewModelOutput } from "@pier/shared/core";
import {
  PANEL_LIMITS,
  type PanelFindingDto,
  type PanelSubjectDto,
  type PanelVerdict,
} from "@pier/shared/protocol";

import type { DbPool, DbTx } from "../db/client.ts";
import { panels } from "../db/schema.ts";

export interface CarriedReviewContext {
  readonly carriedFindings: readonly PanelFindingDto[];
  readonly nextNumber: number;
  readonly priorHeadCommit?: string | undefined;
}

function maxFindingNumber(lists: readonly (readonly PanelFindingDto[] | null | undefined)[]): number {
  let max = 0;
  for (const list of lists) {
    for (const item of list ?? []) {
      const num = /^F([1-9]\d{0,5})$/.exec(item.id)?.[1];
      if (num !== undefined) max = Math.max(max, Number(num));
    }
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
      headCommit: panels.headCommit,
      carriedFindings: panels.carriedFindings,
      openFindings: panels.openFindings,
      resolvedFindings: panels.resolvedFindings,
    })
    .from(panels)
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
  for (const row of rows) {
    maxNum = Math.max(maxNum, maxFindingNumber([row.carriedFindings, row.openFindings, row.resolvedFindings]));
  }
  const latestWithOpen = rows.find((row) => row.openFindings !== null);
  const carried = (latestWithOpen?.openFindings ?? []).map((finding): PanelFindingDto => ({
    id: finding.id,
    summary: finding.summary,
    ...(finding.repro === undefined || finding.repro === null ? {} : { repro: finding.repro }),
    status: "open",
  }));
  const latestCompleted = rows.find((row) => row.status === "completed" && row.headCommit !== null);

  return {
    carriedFindings: carried,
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
  for (const added of output.new_findings) {
    if (openFindings.length >= PANEL_LIMITS.maxFindings * 2) break;
    const repro = added.repro === null || added.repro.trim() === "" ? undefined : added.repro.trim();
    openFindings.push({
      id: `F${nextNum}`,
      summary: added.summary.trim(),
      ...(repro === undefined ? {} : { repro }),
      status: "open",
    });
    nextNum += 1;
  }

  const verdict: PanelVerdict =
    openFindings.length === 0 && materialComplete && output.verdict === "pass" ? "pass" : "findings";

  const summary =
    verdict === "pass"
      ? `Pass — ${output.summary}`
      : `${openFindings.length} open ${openFindings.length === 1 ? "finding" : "findings"}${
          !materialComplete ? " (material truncated)" : ""
        } — ${output.summary}`;

  return {
    ok: true,
    verdict,
    summary: summary.slice(0, PANEL_LIMITS.summaryLength),
    body: output.body,
    openFindings,
    resolvedFindings,
  };
}
