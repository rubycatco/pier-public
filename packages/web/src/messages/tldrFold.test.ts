import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { Markdown } from "./Markdown.tsx";
import { foldedTldr } from "./tldrFold.ts";

const BODY = Array.from({ length: 14 }, (_, n) => `- detail ${n + 1}`).join("\n");

describe("foldedTldr", () => {
  it("folds a long message to its TL;DR line, and leaves a short one or one without it alone", () => {
    expect(foldedTldr(`TL;DR: merged, nothing to do.\n\n${BODY}`)).toBe("TL;DR: merged, nothing to do.");
    expect(foldedTldr("TL;DR: short.")).toBeUndefined();
    expect(foldedTldr(`No summary.\n\n${BODY}`)).toBeUndefined();
    expect(foldedTldr(`> TL;DR: someone else's.\n\n${BODY}`)).toBeUndefined();
  });

  it("keeps the message's link definitions, so a reference link in the TL;DR line stays a link", () => {
    const text = `TL;DR: please approve [the change][pr].\n\n${BODY}\n\n[pr]: https://example.com/change\n  [ci]: https://example.com/ci "CI"`;
    const folded = foldedTldr(text);

    expect(folded).toBe('TL;DR: please approve [the change][pr].\n\n[pr]: https://example.com/change\n[ci]: https://example.com/ci "CI"');
    const html = renderToStaticMarkup(createElement(Markdown, { text: folded ?? "" }));
    expect(html).toMatch(/<a href="https:\/\/example\.com\/change"[^>]*>the change<\/a>/);
    expect(html).not.toContain("detail");
  });

  it("leaves out a definition shown in a code block, which defines nothing", () => {
    const text = `TL;DR: approve [the change][pr].\n\n\`\`\`md\n[pr]: https://example.com/example\n\`\`\`\n\n${BODY}\n\n[pr]: https://example.com/change`;
    const folded = foldedTldr(text);

    expect(folded).toBe("TL;DR: approve [the change][pr].\n\n[pr]: https://example.com/change");
    expect(renderToStaticMarkup(createElement(Markdown, { text: folded ?? "" }))).toContain('href="https://example.com/change"');
  });
});
