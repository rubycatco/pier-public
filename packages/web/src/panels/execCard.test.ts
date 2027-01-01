import { describe, expect, it } from "vitest";

import type { PanelModelRunDto } from "@pier/shared/protocol";

import { execRunFacts, partsOfReport, reportLead, transcriptMissing } from "./execCard.ts";

const run = (values: Partial<PanelModelRunDto> = {}): PanelModelRunDto => ({
  id: "r1",
  runtime: "claude",
  model: "opus",
  name: "claude-opus-5.6-high",
  runner_name: "laptop",
  status: "completed",
  started_at: "2026-12-31T08:00:00.000Z",
  ended_at: "2026-12-31T08:08:00.000Z",
  cost: { usd: 0.42, status: "complete" },
  ...values,
});

describe("execRunFacts", () => {
  it("says how long a model took, what it cost and where it ran", () => {
    expect(execRunFacts(run())).toBe("8 min · $0.42 · laptop");
    expect(execRunFacts(run({ cost: { usd: 0.42, status: "partial" }, runner_name: null }))).toBe("8 min · $0.42 (partial estimate)");
  });

  it("says that a cost is not known, whether nothing was reported or it has no price", () => {
    expect(execRunFacts(run({ cost: undefined }))).toBe("8 min · cost not known · laptop");
    expect(execRunFacts(run({ cost: { usd: null, status: "unknown" } }))).toBe("8 min · cost not known · laptop");
  });
});

describe("reportLead", () => {
  it("is the first line that says something, without its marks", () => {
    expect(reportLead("\n\n## **Not ready** at 789ec63: 2 things have to change.\n\n1. hub.ts:41")).toBe("Not ready at 789ec63: 2 things have to change.");
    expect(reportLead(null)).toBe("");
  });

  it("passes over lines of marks alone, and is empty where no line has a word", () => {
    expect(reportLead("****\n\n**Not ready** at 789ec63.")).toBe("Not ready at 789ec63.");
    expect(reportLead("---\n##\n# Ready")).toBe("Ready");
    expect(reportLead("****\n\n---")).toBe("");
  });

  it("is cut where one line is the whole report", () => {
    const lead = reportLead("word ".repeat(200));
    expect(lead.length).toBeLessThanOrEqual(300);
    expect(lead.endsWith("word…")).toBe(true);
  });
});

describe("partsOfReport", () => {
  const fox = "![fox \\[1\\].png](/api/attachments/5e000000-0000-4000-8000-0000000000a1/fox%20%5B1%5D.png)";
  const other = "![two.png](/api/attachments/5e000000-0000-4000-8000-0000000000a2/two.png)";

  it("takes the pictures at its end from the text", () => {
    expect(partsOfReport(`A fox.\n\nAnd another.\n\n${fox}\n\n${other}`)).toEqual({ text: "A fox.\n\nAnd another.", pictures: `${fox}\n\n${other}` });
    expect(partsOfReport(fox)).toEqual({ text: "", pictures: fox });
  });

  it("leaves the text whole where there are none at its end", () => {
    const text = `Compare ${fox} with\n\n${other}\n\nthe first is better.`;
    expect(partsOfReport(`${text}\n`)).toEqual({ text, pictures: "" });
    expect(partsOfReport("See ![x](https://example.com/x.png)")).toEqual({ text: "See ![x](https://example.com/x.png)", pictures: "" });
    expect(partsOfReport(null)).toEqual({ text: "", pictures: "" });
  });
});

describe("transcriptMissing", () => {
  it("says why there is none: its computer has no file of it, or is gone", () => {
    expect(transcriptMissing(run(), 0, undefined)).toBe("laptop has no transcript of this call. A transcript is kept for 30 days, and a model that never started has none.");
    expect(transcriptMissing(run({ runner_name: null }), undefined, "RUN_NOT_FOUND")).toBe("The computer that kept this transcript is no longer in Pier.");
  });

  it("says nothing while it is read, when there is one, or when its computer may answer later", () => {
    expect(transcriptMissing(run(), undefined, undefined)).toBeUndefined();
    expect(transcriptMissing(run(), 12, undefined)).toBeUndefined();
    expect(transcriptMissing(run(), undefined, "RUNNER_UNAVAILABLE")).toBeUndefined();
  });
});
