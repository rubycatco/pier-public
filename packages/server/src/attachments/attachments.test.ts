import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { markdownFor } from "./attachments.ts";
import { describeAttachments } from "./attachmentsSuite.ts";
import { diskStore } from "./store.ts";

describeAttachments("on disk", async () => {
  const root = await mkdtemp(join(tmpdir(), "pier-attachments-"));
  return {
    store: diskStore(root),
    keys: async () =>
      (await readdir(root, { recursive: true, withFileTypes: true }))
        .filter((entry) => entry.isFile() && !entry.parentPath.endsWith("incoming"))
        .map((entry) => entry.name)
        .toSorted(),
    close: () => rm(root, { recursive: true, force: true }),
  };
});

describe("the Markdown for an attachment", () => {
  it("escapes what would end the label or the link early", () => {
    expect(markdownFor("a [b].txt", "text/plain", "/api/attachments/x/a%20%5Bb%5D.txt")).toBe("[a \\[b\\].txt](/api/attachments/x/a%20%5Bb%5D.txt)");
    expect(markdownFor("p).svg", "image/svg+xml", "/api/attachments/x/p).svg")).toBe("![p).svg](/api/attachments/x/p%29.svg)");
  });
});
