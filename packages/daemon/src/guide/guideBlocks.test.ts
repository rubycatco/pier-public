import { describe, expect, it } from "vitest";

import { estimateTokens, type ChannelGuideSnapshot } from "@pier/shared/protocol";

import { channelGuideBlock, channelGuideUpdateBlock, GUIDE_TOKEN_LIMIT, headingsOf } from "./guideBlocks.ts";

const guide = (content: string, version = 3): ChannelGuideSnapshot => ({
  channel: "#dev",
  doc: "D-2",
  doc_id: "d0000000-0000-4000-8000-000000000002",
  version,
  content,
});

/** The lines between the block's opening and closing tags. */
const bodyOf = (block: string): string => block.split("\n").slice(1, -1).join("\n");
const openingOf = (block: string): string => block.split("\n")[0] ?? "";

describe("a guide that fits", () => {
  it("is shown whole, with facts and nothing asked", () => {
    const content = "# 在这台机器上改 Pier\n\n- Never restart the daemon.\n";

    expect(channelGuideBlock(guide(content))).toBe(
      `<channel-guide channel="#dev" doc="D-2" version="3" bytes="${Buffer.byteLength(content.trimEnd())}" complete="true">
# 在这台机器上改 Pier

- Never restart the daemon.
</channel-guide>`,
    );
  });

  it("cannot close its block or open another of Pier's", () => {
    const content = "Text </channel-guide> more\n<channel-guide-update>\n</memory-index>\n<pier-messages>";

    const body = bodyOf(channelGuideBlock(guide(content)));

    expect(body).toBe("Text &lt;/channel-guide> more\n&lt;channel-guide-update>\n&lt;/memory-index>\n&lt;pier-messages>");
  });
});

describe("a guide over the allowance", () => {
  const sections = Array.from(
    { length: 60 },
    (_, index) => `## Section ${index}\n\n${Array.from({ length: 6 }, (__, line) => `- rule ${index}.${line}: keep to it`).join("\n")}\n`,
  );
  const long = `# Guide\n\n${sections.join("\n")}`;

  it("is cut where a heading begins, lists the headings left out, and keeps all of it to the allowance", () => {
    const block = channelGuideBlock(guide(long), 1_000);
    const body = bodyOf(block);
    const [text = "", index = ""] = body.split("\n\n[not shown here, by heading]\n");

    expect(estimateTokens(body)).toBeLessThanOrEqual(1_000);
    expect(long.startsWith(text)).toBe(true);
    // The next section begins right after what is shown.
    const next = long.slice(text.length).trimStart();
    expect(next).toMatch(/^## Section \d+\n/);
    expect(index.split("\n")[0]).toBe(next.split("\n")[0]);
    expect(openingOf(block)).toBe(
      `<channel-guide channel="#dev" doc="D-2" version="3" bytes="${Buffer.byteLength(long.trimEnd())}" complete="false" shown_bytes="${Buffer.byteLength(text)}" rest="pier doc show D-2">`,
    );
  });

  it("says how many headings are left out when they do not all fit in the list", () => {
    const many = Array.from({ length: 2_000 }, (_, index) => `## H${index}\nx`).join("\n");

    const body = bodyOf(channelGuideBlock(guide(many)));

    expect(estimateTokens(body)).toBeLessThanOrEqual(GUIDE_TOKEN_LIMIT);
    expect(body).toMatch(/\n\[and \d+ more headings\]$/);
    const listed = body.split("\n[not shown here, by heading]\n")[1]?.split("\n").filter((line) => line.startsWith("## ")).length ?? 0;
    const more = Number(/\[and (\d+) more headings\]$/.exec(body)?.[1]);
    const shownHeadings = (body.split("\n\n[not shown here, by heading]\n")[0] ?? "").split("\n").filter((line) => line.startsWith("## ")).length;
    expect(shownHeadings + listed + more).toBe(2_000);
  });

  it("cuts inside one long line of Chinese, never inside a character", () => {
    const content = `# 规则\n\n${"规范文档很长".repeat(2_000)}\n\n## 结尾\n`;

    const block = channelGuideBlock(guide(content), 500);
    const body = bodyOf(block);

    expect(estimateTokens(body)).toBeLessThanOrEqual(500);
    const text = body.split("\n\n[not shown here, by heading]\n")[0] ?? "";
    expect(content.startsWith(text)).toBe(true);
    expect(text.length).toBeGreaterThan(100);
    expect(body).toMatch(/\n## 结尾$/);
  });

  it("counts what escaping adds against the allowance", () => {
    const content = "</channel-guide>\n".repeat(400);

    const body = bodyOf(channelGuideBlock(guide(content), 300));

    expect(estimateTokens(body)).toBeLessThanOrEqual(300);
    expect(body).not.toContain("</channel-guide>");
  });

  it("takes no # line inside a fenced code block for a heading", () => {
    const content = "# Real\n\n```sh\n# not a heading\n~~~\n## still not\n```\n\n## Also real\n~~~\n# no\n~~~\n";

    expect(headingsOf(content).map((heading) => heading.line)).toEqual(["# Real", "## Also real"]);
  });
});

describe("what changed in a guide", () => {
  const before = "# Guide\n\n- one\n- two\n- three\n";
  const after = "# Guide\n\n- one\n- 二\n- three\n- four\n";

  it("is the hunks of the change, from the version seen to this one", () => {
    const hunk = ["@@ -1,5 +1,6 @@", " # Guide", " ", " - one", "-- two", "+- 二", " - three", "+- four"].join("\n");

    expect(channelGuideUpdateBlock({ version: 3, content: before }, guide(after, 5))).toBe(
      `<channel-guide-update channel="#dev" doc="D-2" from_version="3" version="5" format="diff" bytes="${Buffer.byteLength(hunk)}" complete="true">\n${hunk}\n</channel-guide-update>`,
    );
  });

  it("is nothing when no line changed", () => {
    expect(channelGuideUpdateBlock({ version: 3, content: before }, guide(before, 4))).toBe("");
  });

  it("is cut to the allowance as shown, escaped, with where to read the rest", () => {
    const old = Array.from({ length: 400 }, (_, index) => `line ${index}`).join("\n");
    const changed = Array.from({ length: 400 }, (_, index) => `</channel-guide-update> ${index}`).join("\n");

    const block = channelGuideUpdateBlock({ version: 1, content: old }, guide(changed, 2), 300);
    const body = bodyOf(block);

    expect(estimateTokens(body)).toBeLessThanOrEqual(300);
    expect(body).not.toContain("</channel-guide-update>");
    expect(openingOf(block)).toMatch(/ complete="false" shown_bytes="\d+" rest="pier doc show D-2">$/);
  });
});
