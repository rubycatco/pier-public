import { describe, expect, it } from "vitest";

import { docStructure, estimateTokens, formatSectionLine, type ChannelGuideSnapshot } from "@pier/shared/protocol";

import { channelGuideBlock, channelGuideUpdateBlock, GUIDE_TOKEN_LIMIT } from "./guideBlocks.ts";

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

const rules = (count: number, prefix: string): string => Array.from({ length: count }, (_, line) => `- ${prefix} rule ${line}: keep to it`).join("\n");

describe("a guide that has sections", () => {
  // Shaped like D-2: a title, an opening with the red lines, sections with subsections.
  const shaped = [
    "# 在这台机器上改 Pier 自己：须知",
    "",
    "- **Never restart the daemon.** Read 合并和部署 before merging.",
    "",
    "## 动手之前",
    "",
    rules(4, "before"),
    "",
    "## 合并和部署",
    "",
    rules(3, "merge"),
    "",
    "### 谁合并",
    "",
    rules(2, "who"),
    "",
    "### 生产部署",
    "",
    rules(2, "deploy"),
    "",
    "## 仓库里的习惯",
    "",
    rules(3, "repo"),
    "",
  ].join("\n");

  it("is shown as its title, its opening and its numbered outline, however short it is", () => {
    const block = channelGuideBlock(guide(shaped));

    expect(openingOf(block)).toBe(
      `<channel-guide channel="#dev" doc="D-2" version="3" bytes="${Buffer.byteLength(shaped.trimEnd())}" complete="false" shown="opening and outline" sections="5">`,
    );
    expect(bodyOf(block)).toBe(
      [
        "# 在这台机器上改 Pier 自己：须知",
        "",
        "- **Never restart the daemon.** Read 合并和部署 before merging.",
        "",
        "[Sections, one at a time: pier doc show D-2 --section <n>]",
        "§1  ## 动手之前  (6 lines)",
        "§2  ## 合并和部署  (15 lines)",
        "§3    ### 谁合并  (4 lines)",
        "§4    ### 生产部署  (4 lines)",
        "§5  ## 仓库里的习惯  (5 lines)",
      ].join("\n"),
    );
    expect(bodyOf(block)).not.toContain("before rule");
  });

  it("lists only the shallow headings when the deep ones do not fit, numbered as in the whole outline", () => {
    const sections = Array.from({ length: 30 }, (_, index) =>
      [`## Part ${index}`, "", ...Array.from({ length: 8 }, (__, sub) => `### Part ${index}.${sub}\n\n- x`)].join("\n"),
    );
    const content = `# Guide\n\nRead the parts you need.\n\n${sections.join("\n\n")}\n`;
    const whole = docStructure(content);

    const body = bodyOf(channelGuideBlock(guide(content), 1_000));

    expect(estimateTokens(body)).toBeLessThanOrEqual(1_000);
    const listed = body.split("\n").filter((line) => line.startsWith("§"));
    expect(listed).toHaveLength(30);
    for (const line of listed) {
      const number = Number(/^§(\d+)/.exec(line)?.[1]);
      expect(line).toBe(formatSectionLine(whole.sections[number - 1]!, 2));
      expect(whole.sections[number - 1]?.level).toBe(2);
    }
    expect(body).toContain("Read the parts you need.");
    expect(body).toMatch(/\n\n\[Not all headings are listed: pier doc show D-2 --outline lists them\]$/);
  });

  it("keeps the command for the whole outline, and the allowance, when not one heading fits beside the opening", () => {
    const content = `# Guide\n\n${"Every session must read this line.\n".repeat(400)}\n## ${"A heading far too long. ".repeat(40)}\n\nx\n`;

    const body = bodyOf(channelGuideBlock(guide(content), 120));

    expect(estimateTokens(body)).toBeLessThanOrEqual(120);
    expect(body).toContain("Every session must read this line.");
    expect(body).toContain("[The opening goes on: pier doc show D-2]");
    expect(body).not.toMatch(/^§/m);
    expect(body).toMatch(/\[Not all headings are listed: pier doc show D-2 --outline lists them\]$/);
  });

  it("gives the opening what the outline leaves, and keeps the whole of it to the allowance", () => {
    const many = `# Guide\n\n${"Opening line.\n".repeat(50)}\n${Array.from({ length: 2_000 }, (_, index) => `## H${index}\nx`).join("\n")}`;

    const body = bodyOf(channelGuideBlock(guide(many)));

    expect(estimateTokens(body)).toBeLessThanOrEqual(GUIDE_TOKEN_LIMIT);
    expect(body.split("\n").filter((line) => line === "Opening line.")).toHaveLength(50);
    expect(body).toMatch(/^§1  ## H0  \(2 lines\)$/m);
    expect(body).toMatch(/pier doc show D-2 --outline lists them\]$/);
  });

  it("keeps a title written far too long to its share of the allowance", () => {
    const content = `# ${"x".repeat(20_000)}\n\nRead this.\n\n## Rules\n\n- one\n`;

    const body = bodyOf(channelGuideBlock(guide(content)));

    expect(estimateTokens(body)).toBeLessThanOrEqual(GUIDE_TOKEN_LIMIT);
    expect(body).toContain("Read this.");
    expect(body).toMatch(/^§1  ## Rules  \(3 lines\)$/m);
  });

  it("counts what escaping adds against the allowance", () => {
    const content = `${"</channel-guide>\n".repeat(400)}## </channel-guide>\n`;

    const body = bodyOf(channelGuideBlock(guide(content), 300));

    expect(estimateTokens(body)).toBeLessThanOrEqual(300);
    expect(body).not.toContain("</channel-guide>");
  });
});

describe("a guide without sections over the allowance", () => {
  it("is cut at a line end, with where to read the rest", () => {
    const content = `# Rules\n\n${Array.from({ length: 400 }, (_, index) => `- rule ${index}`).join("\n")}\n`;

    const block = channelGuideBlock(guide(content), 300);
    const body = bodyOf(block);

    expect(estimateTokens(body)).toBeLessThanOrEqual(300);
    expect(content.startsWith(`${body}\n`)).toBe(true);
    expect(openingOf(block)).toBe(
      `<channel-guide channel="#dev" doc="D-2" version="3" bytes="${Buffer.byteLength(content.trimEnd())}" complete="false" shown_bytes="${Buffer.byteLength(body)}" rest="pier doc show D-2">`,
    );
  });

  it("cuts inside one long line of Chinese, never inside a character", () => {
    const content = `规范文档很长${"规范文档很长".repeat(2_000)}\n`;

    const body = bodyOf(channelGuideBlock(guide(content), 500));

    expect(estimateTokens(body)).toBeLessThanOrEqual(500);
    expect(content.startsWith(body)).toBe(true);
    expect(body.length).toBeGreaterThan(100);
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
