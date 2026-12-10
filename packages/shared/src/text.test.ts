import { describe, expect, it } from "vitest";

import { MAX_THREAD_TOPIC_CHARS, summarizeThreadTopic } from "./protocol/index.ts";

describe("summarizeThreadTopic", () => {
  it("strips Markdown headings, lists, quotes, links, and emphasis while keeping @mentions and snake_case intact", () => {
    const markdown = [
      "## **频道信号分级** (`read_states.last_read_seq`)",
      "> 1. [x] 请 @max_agent 核对 [API 指南](/docs/API.md) 与 ~~旧计数~~ _新回复_ 展示",
    ].join("\n");

    expect(summarizeThreadTopic(markdown, 120)).toBe(
      "频道信号分级 (read_states.last_read_seq) 请 @max_agent 核对 API 指南 与 旧计数 新回复 展示",
    );
  });

  it("extracts image alt text or attachment filenames and handles code-only messages", () => {
    expect(summarizeThreadTopic("![](https://pier.local/api/attachments/abc/screen%20shot.png)\n看看截图")).toBe(
      "screen shot.png 看看截图",
    );
    expect(summarizeThreadTopic("![Mobile header overflow](/api/attachments/123/img.png)")).toBe(
      "Mobile header overflow",
    );
    expect(summarizeThreadTopic("```ts\nconst status = a | b;\n```")).toBe("const status = a | b;");
  });

  it("truncates by Unicode code points without splitting surrogate-pair emoji and returns undefined when empty", () => {
    const emojiHeavy =
      "🚀🔥✨🧪 频道高密度讨论串阅读与实时脉冲信标体验评审第二波验证消息超长截断测试文本内容补足超过四十八个码点上限确保触发省略号";
    const summary = summarizeThreadTopic(emojiHeavy);
    expect(summary).toBeDefined();
    expect(Array.from(summary ?? "").length).toBe(MAX_THREAD_TOPIC_CHARS);
    expect(summary?.endsWith("…")).toBe(true);
    expect(summary?.includes("\uFFFD")).toBe(false);

    expect(summarizeThreadTopic("   \n---\n```\n```\n")).toBeUndefined();
  });
});
