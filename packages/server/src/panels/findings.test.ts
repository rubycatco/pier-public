import { describe, expect, it } from "vitest";

import { REVIEW_OUTPUT_JSON_SCHEMA } from "@pier/shared/core";
import { PANEL_LIMITS, type PanelConclusionDto, type PanelFindingDto, type PanelSubjectDto } from "@pier/shared/protocol";

import { evaluateReviewRound } from "./findings.ts";
import { composeReviewPrompt, renderPanelCardMarkdown } from "./materials.ts";

const DIFF: PanelSubjectDto = {
  kind: "code",
  repo: "acme/widget",
  base_commit: "1".repeat(40),
  head_commit: "2".repeat(40),
  diff_truncated: false,
  tests_executed: false,
};

interface Given {
  readonly verdict?: "pass" | "findings";
  readonly prior?: readonly unknown[];
  readonly found?: readonly unknown[];
  readonly carried?: readonly PanelFindingDto[];
  readonly recorded?: readonly PanelFindingDto[];
  readonly roundsSincePass?: number;
  readonly next?: number;
  readonly subject?: PanelSubjectDto;
}

function evaluate(given: Given) {
  return evaluateReviewRound({
    subject: given.subject ?? DIFF,
    carriedFindings: given.carried ?? [],
    recordedFindings: given.recorded ?? [],
    nextFindingNumber: given.next ?? 1,
    roundsSincePass: given.roundsSincePass ?? 0,
    askAboutScope: "ada",
    runCompleted: true,
    rawOutput: JSON.stringify({
      verdict: given.verdict ?? "findings",
      summary: "Read it all.",
      body: "Analysis.",
      prior_findings: given.prior ?? [],
      new_findings: given.found ?? [],
    }),
  });
}

const finding = (basis: unknown, citation: unknown, summary = "It goes wrong.") => ({ basis, citation, summary, repro: null });

describe("what a review's finding rests on (T-1595)", () => {
  it.each(["task", "regression", "rule", "safety"])("blocks on %s, and keeps what it cites", (basis) => {
    const round = evaluate({ found: [finding(basis, "The brief: “exports open in a spreadsheet”.")] });
    expect(round.verdict).toBe("findings");
    expect(round.openFindings).toEqual([
      { id: "F1", summary: "It goes wrong.", basis, citation: "The brief: “exports open in a spreadsheet”.", status: "open" },
    ]);
    expect(round.recordedFindings).toEqual([]);
  });

  it.each([
    ["no basis", { summary: "It goes wrong.", repro: null }],
    ["a basis it was not offered", finding("robustness", "parse()")],
    ["a basis that is not text", finding(7, ["parse()"])],
    ["nothing cited", finding("safety", "  ")],
    ["a citation that is not text", finding("task", null)],
    ["`none` written another way", finding("None of these", "parse()")],
  ])("blocks with %s, one finding at a time, and says why", (_what, bad) => {
    const round = evaluate({ found: [bad, finding("none", "parse()", "An odd input is read wrongly.")] });
    expect(round.ok).toBe(true);
    expect(round.verdict).toBe("findings");
    expect(round.openFindings).toEqual([
      { id: "F1", summary: "It goes wrong.", status: "open", evidence: "Counted as blocking: the reviewer named no valid basis with a citation." },
    ]);
    expect(round.recordedFindings.map((each) => each.id)).toEqual(["F2"]);
  });

  it.each(["pass", "findings"] as const)("passes when all it found is recorded, whichever verdict it gave (%s)", (verdict) => {
    const round = evaluate({ verdict, found: [{ ...finding("none", "parse()"), repro: "parse('<a b=/>')" }] });
    expect(round.verdict).toBe("pass");
    expect(round.openFindings).toEqual([]);
    expect(round.recordedFindings).toEqual([{ id: "F1", summary: "It goes wrong.", repro: "parse('<a b=/>')", citation: "parse()", status: "recorded" }]);
    expect(round.summary).toBe("Pass, 1 recorded, not blocking — Read it all.");
  });

  it("records without a citation, and never passes a cut diff or a verdict of findings that lists none", () => {
    expect(evaluate({ found: [finding("none", "")] }).verdict).toBe("pass");
    expect(evaluate({ verdict: "pass", found: [finding("none", "x")], subject: { ...DIFF, diff_truncated: true } }).verdict).toBe("findings");
    expect(evaluate({ verdict: "findings" }).verdict).toBe("findings");
  });

  it("keeps an open finding from before bases open until it is resolved with evidence", () => {
    const carried: PanelFindingDto[] = [{ id: "F3", summary: "From before.", status: "open" }];
    const kept = evaluate({ verdict: "pass", carried, next: 4, prior: [{ id: "F3", status: "open", evidence: "Still there." }] });
    expect(kept.verdict).toBe("findings");
    expect(kept.openFindings).toEqual([{ id: "F3", summary: "From before.", status: "open", evidence: "Still there." }]);
    const done = evaluate({ verdict: "pass", carried, next: 4, prior: [{ id: "F3", status: "resolved", evidence: "Line 4 checks it." }] });
    expect(done.verdict).toBe("pass");
    // Only a new finding can be recorded: a reviewer cannot wave an open one through.
    expect(evaluate({ verdict: "pass", carried, prior: [{ id: "F3", status: "recorded", evidence: "Not asked for." }] }).ok).toBe(false);
  });

  it("keeps the latest recorded findings on the card, this round's last", () => {
    const recorded = Array.from({ length: PANEL_LIMITS.maxRecordedFindings }, (_, at): PanelFindingDto => ({ id: `F${at + 1}`, summary: "Seen.", status: "recorded" }));
    const round = evaluate({ recorded, next: 60, found: [finding("none", "parse()")] });
    expect(round.recordedFindings).toHaveLength(PANEL_LIMITS.maxRecordedFindings);
    expect(round.recordedFindings[0]!.id).toBe("F2");
    expect(round.recordedFindings.at(-1)!.id).toBe("F60");
  });

  it("still loses a round of more findings than its limit, which the schema tells the reviewer", () => {
    expect(evaluate({ found: Array.from({ length: PANEL_LIMITS.maxFindings + 1 }, () => finding("none", "x")) }).ok).toBe(false);
    expect(REVIEW_OUTPUT_JSON_SCHEMA.properties.new_findings.description).toContain(`At most ${PANEL_LIMITS.maxFindings}`);
  });
});

describe("the question about the scope (T-1595)", () => {
  const blocking = [finding("task", "The brief: “exports open in a spreadsheet”.")];

  it("comes with new blocking findings from the third round on", () => {
    expect(evaluate({ found: blocking, roundsSincePass: 1 }).scopeQuestion).toBeUndefined();
    const third = evaluate({ found: blocking, roundsSincePass: 2 });
    expect(third.scopeQuestion).toEqual({ round: 3, ask: "ada" });
    expect(third.summary).toBe("1 open finding — Round 3 still found new blocking problems: ask ada about the scope before fixing more. Read it all.");
    expect(evaluate({ found: blocking, roundsSincePass: 3 }).scopeQuestion).toEqual({ round: 4, ask: "ada" });
  });

  it("does not come when only old findings stay open, or new ones are only recorded", () => {
    const carried: PanelFindingDto[] = [{ id: "F1", summary: "Old.", status: "open" }];
    const prior = [{ id: "F1", status: "open", evidence: "Still there." }];
    expect(evaluate({ carried, prior, next: 2, roundsSincePass: 5 }).scopeQuestion).toBeUndefined();
    expect(evaluate({ carried, prior, next: 2, roundsSincePass: 5, found: [finding("none", "x")] }).scopeQuestion).toBeUndefined();
  });
});

const card = (more: Partial<PanelConclusionDto>): string =>
  renderPanelCardMarkdown({ panel_id: "p", kind: "review", trigger: "manual", status: "completed", subject: DIFF, summary: "Read it all.", models: [], ...more }, "T-42");

describe("the review card (T-1595)", () => {
  it("lists what blocks with its basis, and what is only recorded under its own heading", () => {
    const text = card({
      open_findings: [{ id: "F2", summary: "Shows a private channel.", basis: "safety", citation: "channels.ts:12", status: "open" }],
      recorded_findings: [{ id: "F1", summary: "An odd input is read wrongly.", citation: "parse()", repro: "parse('`')", status: "recorded" }],
    });
    expect(text).toContain("### Open findings (1)\n- **F2:** Shows a private channel.\n  - Basis: safety — channels.ts:12");
    expect(text).toContain("### Recorded, not blocking (1)\n- **F1:** An odd input is read wrongly. — parse()\n  - Repro: `parse(''')`");
    expect(text).not.toContain("ask about the scope");
  });

  it("gives the command that asks about the scope, naming its handle in code only", () => {
    const text = card({ scope_question: { round: 3, ask: "ada" } });
    expect(text).toContain("### Round 3: ask about the scope first");
    expect(text).toContain("pier task block T-42 --on answer --for @ada --reason");
    expect(text).toContain('--option "Cut this part" --option "Record the rest and merge" --option "Fix one more round"');
    expect(text.replaceAll(/```[\s\S]*?```|`[^`]*`/g, "")).not.toContain("@");
  });
});

const prompt = (recordedFindings: readonly PanelFindingDto[], materialBody = "+const a = 2;"): string =>
  composeReviewPrompt({
    taskRef: "T-42",
    taskTitle: "Exports",
    briefText: "[2] @ada (brief): Exports open in a spreadsheet.",
    subject: DIFF,
    guide: null,
    carriedFindings: [
      { id: "F1", summary: "Old.", status: "open" },
      { id: "F2", summary: "Commas split a cell.", basis: "task", citation: "“open in a spreadsheet”", status: "open" },
    ],
    recordedFindings,
    materialBody,
    expandedRefs: [],
  }).prompt;

describe("what the next review is given (T-1595)", () => {
  it("shows what is recorded apart from what is open, with why the open ones block", () => {
    const text = prompt([{ id: "F3", summary: "An odd input is read wrongly.", status: "recorded" }]);
    expect(text).toContain("<prior-open-findings>\n- F1: Old.\n- F2 (task: “open in a spreadsheet”): Commas split a cell.\n</prior-open-findings>");
    expect(text).toContain("<recorded-findings>\n- F3: An odd input is read wrongly.\n</recorded-findings>");
    expect(prompt([])).not.toContain("<recorded-findings>");
  });

  it("cuts the oldest recorded ones first, and nothing of the diff, when room is short", () => {
    const recorded = [3, 4].map((n): PanelFindingDto => ({ id: `F${n}`, summary: `${n} `.repeat(200), status: "recorded" }));
    const sees = (room: number) => {
      const text = prompt(recorded, "d".repeat(PANEL_LIMITS.promptLength - room));
      return { ids: ["F3", "F4"].filter((id) => text.includes(`- ${id}:`)), wholeDiff: text.includes("d\n</code-diff>") };
    };
    expect(sees(2_000)).toEqual({ ids: ["F3", "F4"], wholeDiff: true });
    expect(sees(1_100)).toEqual({ ids: ["F4"], wholeDiff: true });
    expect(sees(700)).toEqual({ ids: [], wholeDiff: true });
  });
});
