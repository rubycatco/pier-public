import { describe, expect, it } from "vitest";

import { absenceReason, cardBadge, cardSummary, cardTitle, runStatusBadge, shortSha, sourceHref, sourceView } from "./panelCard.ts";

describe("sourceView", () => {
  it("says what a review of a plan message read: the message and the channel's guide, with links not fetched", () => {
    expect(
      sourceView("review", {
        kind: "plan_message",
        source_ref: "T-42:5",
        source_seq: 5,
        guide: { doc: "D-2", version: 63 },
        unfetched_urls: ["https://example.com/a"],
      }),
    ).toEqual({
      lead: "Plan",
      ref: { kind: "target", ref: "T-42:5", text: "T-42:5" },
      parts: [],
      guide: { kind: "doc", ref: "D-2", text: "D-2 v63" },
      warnings: [],
      limits: ["Advisory only"],
      unfetched: ["https://example.com/a"],
    });
  });

  it("pins a plan Doc to its version and warns when the plan was cut", () => {
    const view = sourceView("review", { kind: "plan_doc", doc_ref: "D-12", doc_version: 3, truncated: true });
    expect(view.ref).toEqual({ kind: "doc", ref: "D-12", text: "D-12 v3" });
    expect(view.warnings).toEqual(["Plan truncated: the reviewer read only its beginning."]);
    expect(view.limits).toEqual(["Advisory only"]);
  });

  it("names a plan message as it is cited", () => {
    const view = sourceView("review", { kind: "plan_message", source_ref: "T-42:5", source_seq: 5 });
    expect(view.lead).toBe("Plan");
    expect(view.ref?.ref).toBe("T-42:5");
    expect(view.warnings).toEqual([]);
  });

  it("says a code review is a static diff whose tests did not run, and when its diff was cut", () => {
    const view = sourceView("review", {
      kind: "code",
      repo: "rubycatco/pier",
      base_ref: "main",
      base_commit: "0123456789abcdef0123456789abcdef01234567",
      head_commit: "fedcba9876543210fedcba9876543210fedcba98",
      prior_commit: "aaaaaaaa11111111",
      pr_number: 81,
      diff_truncated: true,
      tests_executed: false,
    });
    expect(view.lead).toBe("Diff");
    expect(view.ref).toBeUndefined();
    expect(view.parts).toEqual(["rubycatco/pier", "0123456..fedcba9", "PR #81", "against main", "last reviewed at aaaaaaa"]);
    expect(view.limits).toEqual(["Static diff", "Tests not executed", "Advisory only"]);
    expect(view.warnings).toEqual(["Diff truncated: the reviewer read only part of the change."]);
  });

  it("says which code executors looked at, and what each was not given", () => {
    const view = sourceView("exec", {
      kind: "exec",
      ask: "Is it right?",
      code: { repo: "acme/webapp", commit: "fedcba9876543210fedcba9876543210fedcba98", prior_commit: "aaaaaaaa11111111", pr_number: 81 },
      materials: [],
      not_given: [{ ref: "T-9", reason: "grok may not read what is in #loans", names: ["grok-4.7"] }, { ref: "D-3", reason: "there is none" }],
      origins: [],
    });
    expect([view.lead, view.parts, view.limits]).toEqual(["Code", ["acme/webapp", "fedcba9", "PR #81", "last looked at aaaaaaa"], []]);
    expect(view.warnings).toEqual(["Not given to grok-4.7: T-9, as grok may not read what is in #loans.", "Not given: D-3, as there is none."]);
    expect(sourceView("exec", { kind: "exec", ask: "?", materials: [], not_given: [], origins: [] }).lead).toBe("No code");
  });
});

describe("sourceHref", () => {
  it("opens a Doc's page, a thread, or a Task's message", () => {
    expect(sourceHref({ kind: "doc", ref: "D-12", text: "D-12 v3" }, "ada")).toBe("#/d/D-12");
    expect(sourceHref({ kind: "target", ref: "#general:12", text: "#general:12" }, "ada")).toBe("#/c/general%3A12");
    expect(sourceHref({ kind: "target", ref: "T-42:5", text: "T-42:5" }, "ada")).toBe("#/t/T-42?m=5");
  });
});

describe("badges", () => {
  it("gives a review its verdict and a failed call its failure", () => {
    expect(cardBadge({ kind: "review", status: "completed", verdict: "pass" })).toEqual({ label: "Pass", tone: "emerald" });
    expect(cardBadge({ kind: "review", status: "completed", verdict: "findings" })).toEqual({ label: "Findings", tone: "amber" });
    expect(cardBadge({ kind: "review", status: "failed", verdict: undefined })).toEqual({ label: "Error", tone: "amber" });
    expect(cardBadge({ kind: "exec", status: "completed", verdict: undefined })).toBeUndefined();
    expect(cardBadge({ kind: "exec", status: "failed", verdict: undefined })).toEqual({ label: "Failed", tone: "amber" });
  });

  it("marks every way a model did not answer", () => {
    expect(runStatusBadge("completed")).toBeUndefined();
    expect(runStatusBadge("timed_out")?.label).toBe("Timed out");
    expect(runStatusBadge("aborted")?.label).toBe("Stopped");
    expect(runStatusBadge("unavailable")?.label).toBe("Unavailable");
  });
});

describe("absenceReason", () => {
  it("keeps the model's own reason and never leaves one out", () => {
    expect(absenceReason({ status: "unavailable", reason: "Codex is not installed on mini." })).toBe("Codex is not installed on mini.");
    expect(absenceReason({ status: "timed_out", reason: " " })).toBe("It ran out of time before answering.");
    expect(absenceReason({ status: "completed", reason: null })).toBeUndefined();
  });
});

describe("cardSummary", () => {
  const scope_question = { round: 4, ask: "ada" };
  const models = ["one", "two"];
  const reminder = "Round 4 still found new blocking problems: ask ada about the scope before fixing more.";
  const counts = "2 open findings (material truncated)";

  it("moves only the server's scope reminder, keeping the counts, warnings and reviewer text", () => {
    const summary = `${counts} — ${reminder} Check the export — ${reminder}`;
    expect(cardSummary({ models, kind: "review", scope_question, summary })).toBe(`${counts} — Check the export — ${reminder}`);
  });

  it("keeps the original text without a matching scope question and leaves later quotes alone", () => {
    const summary = `${counts} — ${reminder} Check the export.`;
    expect(cardSummary({ models, kind: "review", summary })).toBe(summary);
    expect(cardSummary({ models, kind: "review", summary, scope_question: { ...scope_question, ask: "keel" } })).toBe(summary);
    expect(cardSummary({ models, kind: "exec", summary, scope_question })).toBe(summary);
    const quote = `${counts} — The previous review said — ${reminder}`;
    expect(cardSummary({ models, kind: "review", scope_question, summary: quote })).toBe(quote);
  });

  it("is left out for one executor alone, whose own lines say it", () => {
    const summary = "reviewer (codex-gpt-6.3-astra-xhigh) reported.";
    expect(cardSummary({ kind: "exec", summary, models: ["one"] })).toBe("");
    expect(cardSummary({ kind: "review", summary, models: ["one"] })).toBe(summary);
  });
});

describe("cardTitle", () => {
  it("names a call of executors and the two kinds of review", () => {
    const asked = { kind: "exec", trigger: "manual", subject: { kind: "exec", ask: "Is it sound?", materials: [], not_given: [], origins: [] } } as const;
    expect([cardTitle({ ...asked, models: ["one"] }), cardTitle({ ...asked, models: ["one", "two"] })]).toEqual(["Executor", "Executors"]);
    expect(cardTitle({ kind: "review", trigger: "manual", subject: { kind: "plan_doc", doc_ref: "D-1", doc_version: 1 }, models: ["one"] })).toBe("Plan review");
    expect(
      cardTitle({
        kind: "review",
        trigger: "pr",
        subject: { kind: "code", repo: "r", base_commit: "a", head_commit: "b", diff_truncated: false, tests_executed: false },
        models: ["one", "two"],
      }),
    ).toBe("Code review of a new pull request");
  });
});

describe("shortSha", () => {
  it("shortens commits but leaves refs alone", () => {
    expect(shortSha("0123456789abcdef")).toBe("0123456");
    expect(shortSha("HEAD")).toBe("HEAD");
  });
});
