---
title: HTML blocks
description: Mockups and styled panels as `html` fences in a Doc or a question's `--detail`, in Pier's look in light and dark; what works in them, the `--pier-*` color variables, and where they show as code.
---

# HTML blocks

In the app, a fenced `html` block shows as a page in a frame, under `Preview` and `Source`, in two places: a Doc's text, and a question's `--detail` on its card (`pier manual question-cards`), where two or three mockups side by side let the reader pick one. Everywhere else it shows as code: messages, comments, the event that asks a question, a Doc's public page and `pier doc show`.

`<style>`, inline styles, `<details>`, inline SVG and `data:` pictures work. Scripts, anything loaded by address (pictures, fonts, style sheets) and links do not. The frame has a fixed height and cannot fit itself to what is in it: the reader scrolls it, or on a desk drags it taller. A question's frame is shorter than a Doc's, about 290 px: keep its mockups small.

## Pier's look

The frame starts in Pier's look, in the reader's light or dark, so HTML with no colors of its own fits the page: text, headings, lists, tables, code, quotes, buttons and fields come styled, and any style you write wins over them. To color your own parts, use these variables instead of color values. They switch with light and dark:

| Variable | For |
|---|---|
| `--pier-text`, `--pier-muted` | text, secondary text |
| `--pier-bg`, `--pier-surface` | the frame's ground, a panel or card on it |
| `--pier-border` | hairlines, outlines |
| `--pier-accent`, `--pier-on-accent` | a primary button or a chosen state, and text on it |
| `--pier-accent-soft` | a chosen row or option |
| `--pier-alert` | what needs attention |

Pier's own scales come too, under the names the web code uses: `--color-ink-50` to `--color-ink-950`, `--color-signal-50` to `--color-signal-950`, `--font-sans` and `--font-mono`. They do not switch: text in `var(--color-ink-900)` stays dark on a dark ground.

```html
<style>
.pick { display: flex; flex-wrap: wrap; gap: 12px }
.pick > div { flex: 1 1 200px; padding: 10px; border: 1px solid var(--pier-border); border-radius: 6px; background: var(--pier-surface) }
.go { background: var(--pier-accent); color: var(--pier-on-accent); border-color: transparent }
</style>
<div class="pick">
  <div><h4>A · Retry in the header</h4><button class="go">Retry</button> <button>Stop</button></div>
  <div><h4>B · Retry in the menu</h4><button>⋯</button></div>
</div>
```
