import { describe, expect, it } from "vitest";

import { formatFileSize } from "../fileSize.ts";
import {
  classifyDiffLine,
  describeMemoryBudget,
  isMarkdownMemoryPath,
  partitionMemoryFiles,
  splitCommitMessage,
} from "./agentMemory.ts";

describe("agentMemory helpers", () => {
  it("separates MEMORY.md and sorts other files by path", () => {
    const files = [
      { path: "skills/deploy/SKILL.md", bytes: 900 },
      { path: "MEMORY.md", bytes: 3_200 },
      { path: "notes/architecture.md", bytes: 1_500 },
    ];
    expect(partitionMemoryFiles(files)).toEqual({
      index: { path: "MEMORY.md", bytes: 3_200 },
      others: [
        { path: "notes/architecture.md", bytes: 1_500 },
        { path: "skills/deploy/SKILL.md", bytes: 900 },
      ],
    });
  });

  it("formats byte sizes and recognizes Markdown extensions", () => {
    expect(formatFileSize(512)).toBe("512 B");
    expect(formatFileSize(2_560)).toBe("2.5 KB");
    expect(formatFileSize(2 * 1024 * 1024)).toBe("2.0 MB");

    expect(isMarkdownMemoryPath("MEMORY.md")).toBe(true);
    expect(isMarkdownMemoryPath("notes/pier-repo.MD")).toBe(true);
    expect(isMarkdownMemoryPath("notes/config.json")).toBe(false);
  });

  it("grades MEMORY.md token usage across normal, >80% warning, and >100% overflow thresholds", () => {
    expect(describeMemoryBudget(2_000, 4_000)).toMatchObject({
      share: 0.5,
      barPercent: 50,
      tone: "signal",
      overLimit: false,
    });
    expect(describeMemoryBudget(3_400, 4_000)).toMatchObject({
      barPercent: 85,
      tone: "amber",
      overLimit: false,
    });
    expect(describeMemoryBudget(4_800, 4_000)).toMatchObject({
      barPercent: 100,
      tone: "amber",
      overLimit: true,
    });
  });

  it("splits commit subjects from optional multi-line bodies and classifies unified diff lines", () => {
    expect(splitCommitMessage("Update repo notes")).toEqual({ subject: "Update repo notes", body: null });
    expect(splitCommitMessage("Update repo notes\n\nAdd Postgres container tip.")).toEqual({
      subject: "Update repo notes",
      body: "Add Postgres container tip.",
    });

    expect(classifyDiffLine("diff --git a/MEMORY.md b/MEMORY.md")).toBe("meta");
    expect(classifyDiffLine("--- a/MEMORY.md")).toBe("meta");
    expect(classifyDiffLine("+++ b/MEMORY.md")).toBe("meta");
    expect(classifyDiffLine("@@ -1,4 +1,5 @@")).toBe("hunk");
    expect(classifyDiffLine("+Added memory line")).toBe("add");
    expect(classifyDiffLine("-Removed memory line")).toBe("remove");
    expect(classifyDiffLine(" Unchanged context")).toBe("context");
  });
});
