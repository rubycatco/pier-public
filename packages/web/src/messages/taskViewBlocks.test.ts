import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { describe, expect, it } from "vitest";

import { TASK_VIEW_LANGUAGE, taskViewBlocks, type TaskViewBlock } from "@pier/shared/protocol";

interface Node {
  readonly type: string;
  readonly lang?: string | null;
  readonly value?: string;
  readonly position?: { readonly start: { readonly line: number; readonly column: number } };
  readonly children?: readonly Node[];
}

/**
 * The blocks the Doc page shows as views: fenced code marked `pier-view` whose fence starts at the first column
 * (`richBlockOf`), as the page's Markdown reads the text. `pier doc show` must find the same ones (T-705).
 */
function pageViews(content: string): TaskViewBlock[] {
  const views: TaskViewBlock[] = [];
  const walk = (node: Node): void => {
    if (node.type === "code" && node.lang === TASK_VIEW_LANGUAGE && node.position?.start.column === 1 && node.value?.trim() !== "") {
      views.push({ line: node.position.start.line, source: node.value ?? "" });
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(unified().use(remarkParse).use(remarkGfm).parse(content) as Node);
  return views;
}

const VIEW = "```pier-view\ngroup: status\n```";

describe("the pier-view blocks pier doc show finds", () => {
  it.each([
    ["quotes and list items", "> ```pier-view\n> group: status\n> ```\n\n- an item\n\n  ```pier-view\n  group: assignee\n```pier-view\ngroup: home\n```\n1. ```pier-view\n   layout: list\n   ```"],
    ["an indented top-level fence", "Text.\n\n  ````markdown\nExample:\n\n```pier-view\ngroup: home\n```\n  ````\n" + VIEW],
    ["a lazy line in an item", "- an item\ncarried on lazily\n  ```pier-view\n  group: home\n  ```\n\nBack at the top.\n\n  ```js\n```pier-view\n  ```"],
    ["longer and other fences", "# V\n\n" + VIEW + "\n\n````markdown\n" + VIEW + "\n````\n~~~pier-view\n~~~\n```js\n```pier-view\n```\n```pier-view x\nlayout: list"],
    ["an HTML comment", `<!--\n${VIEW}\n-->\n${VIEW}`],
    ["a one-line comment", `<!-- one line -->\n${VIEW}`],
    ["a pre block", `<pre>\n${VIEW}\n</pre>\n\n${VIEW}`],
    ["a div up to a blank line", `<div>\n${VIEW}\n\n${VIEW}`],
    ["a lone tag after a paragraph", `Para\n<span>\n${VIEW}`],
    ["a lone tag on a lazy line of an item", `- item\n<x-y>\n${VIEW}`],
    ["processing instructions, declarations and CDATA", `<?php\n${VIEW}\n?>\n${VIEW}\n<!DOCTYPE x\n${VIEW}\n>\n<![CDATA[\n${VIEW}\n]]>\n${VIEW}`],
    ["details", `<details>\n<summary>x</summary>\n\n${VIEW}\n\n</details>`],
    ["thematic breaks", "---\n  ````markdown\n" + VIEW + "\n````\n* * *\n" + VIEW],
  ])("as the page does: %s", (_, content) => {
    expect(taskViewBlocks(content)).toEqual(pageViews(content));
  });

  it("as the page does, over many texts made of lines that open, close and contain blocks", () => {
    const parts = [
      "", "", "text", "```pier-view", "group: home", "```", "````", "````markdown", "~~~", "~~~pier-view", "  ```", "  ```pier-view",
      "- item", "1. item", "10. item", "  - sub", "* ```pier-view", "- ```", "> quote", "> ```pier-view", "# H", "---", "* * *", "    indented",
      "<!--", "-->", "<!-- x -->", "<pre>", "</pre>", "<pre>x</pre>", "<div>", "</div>", "<span>", '<x-y a="1">', "<?php", "?>", "<![CDATA[", "]]>",
    ];
    let seed = 5;
    const next = (n: number): number => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed % n;
    };
    const differing: string[] = [];
    for (let round = 0; round < 3_000; round++) {
      const content = Array.from({ length: 3 + next(12) }, () => parts[next(parts.length)]).join("\n");
      if (JSON.stringify(taskViewBlocks(content)) !== JSON.stringify(pageViews(content))) differing.push(content);
    }
    expect(differing).toEqual([]);
  });
});
