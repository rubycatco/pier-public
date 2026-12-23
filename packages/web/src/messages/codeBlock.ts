/**
 * Blocks of code in Markdown: what language a fenced block says it is in, the
 * code itself as written, and which grammar colours it. The grammars live in a
 * chunk of their own (`highlight.ts`), loaded the first time a block in a
 * language it knows is shown: a conversation without code loads none of it.
 */

import type { MarkdownNode } from "./diagram.ts";

/** Full commit IDs and digests can wrap within a line without changing the quoted or copied text. */
export function isLongHash(value: unknown): boolean {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|(?:sha256:)?[a-f0-9]{64})$/i.test(value);
}

/** Grammars `highlight.ts` registers, by the name a block may give its language with. */
const GRAMMARS: Readonly<Record<string, string>> = {
  bash: "bash",
  sh: "bash",
  shell: "bash",
  zsh: "bash",
  console: "shell",
  "shell-session": "shell",
  typescript: "typescript",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  javascript: "javascript",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  json: "json",
  jsonc: "json",
  json5: "json",
  yaml: "yaml",
  yml: "yaml",
  python: "python",
  py: "python",
  sql: "sql",
  psql: "sql",
  postgres: "sql",
  postgresql: "sql",
  diff: "diff",
  patch: "diff",
  go: "go",
  golang: "go",
  rust: "rust",
  rs: "rust",
  css: "css",
  xml: "xml",
  html: "xml",
  svg: "xml",
  markdown: "markdown",
  md: "markdown",
  kotlin: "kotlin",
  kt: "kotlin",
  kts: "kotlin",
  swift: "swift",
  dockerfile: "dockerfile",
  docker: "dockerfile",
  ini: "ini",
  toml: "ini",
  ruby: "ruby",
  rb: "ruby",
  java: "java",
};

/** Longer than this, a block is shown as it is: colouring it would hold up the page for little. */
export const MAX_HIGHLIGHTED_LENGTH = 20_000;

/** What a fenced block holds: its code as written, the language its author gave, and the grammar for it if there is one. */
export interface CodeBlockInfo {
  /** The code, without the line break that closes the block: what Copy puts on the clipboard. */
  readonly source: string;
  /** The language as its author wrote it after the fence, or undefined when none was given. */
  readonly language: string | undefined;
  /** The grammar `highlight.ts` colours it with, or undefined to show it uncoloured. */
  readonly grammar: string | undefined;
}

/** The block of code a `pre` element holds, or undefined when it holds anything else. */
export function codeBlockInfo(pre: MarkdownNode | undefined): CodeBlockInfo | undefined {
  const [code, ...others] = pre?.children ?? [];
  if (code === undefined || others.length > 0 || code.type !== "element" || code.tagName !== "code") return undefined;
  const classes = code.properties?.className;
  const marked = Array.isArray(classes)
    ? classes.find((name): name is string => typeof name === "string" && name.startsWith("language-"))
    : undefined;
  const language = marked === undefined ? undefined : marked.slice("language-".length);
  const text = (code.children ?? []).map((child) => (child.type === "text" ? (child.value ?? "") : "")).join("");
  const source = text.endsWith("\n") ? text.slice(0, -1) : text;
  const grammar =
    language === undefined || source.length > MAX_HIGHLIGHTED_LENGTH ? undefined : GRAMMARS[language.toLowerCase()];
  return { source, language, grammar };
}

/** The grammar names `highlight.ts` must register. */
export const GRAMMAR_NAMES: readonly string[] = [...new Set(Object.values(GRAMMARS))].toSorted();

/** Column alignment matters for drawings and plain text tables. Leave code and prose free to wrap. */
export function alignedColumns(source: string, language: string | undefined): "drawing" | "table" | undefined {
  if (language && !/^(?:text|txt|plaintext|ascii|table)$/i.test(language)) return undefined;
  if (!source.includes("\n")) return undefined;
  if (/[─━═]{2}|\+[-=]{2,}\+/.test(source)) return "drawing";

  // Look for the same separator or start of a second column on adjacent rows.
  // Ignore list markers and leading indentation, which are common in ordinary text.
  let previous = -1;
  for (const line of source.split("\n")) {
    const divider = line.startsWith("|") || line.endsWith("|") ? line.indexOf("|", 1) : -1;
    const gap = /^\s*(?:[-+*]|\d+[.)])\s/.test(line) ? null : /\S(?: {2,}|\t+)\S/.exec(line);
    const column = divider > 0 ? divider : gap === null ? -1 : gap.index + gap[0].length - 1;
    if (column !== -1 && column === previous) return "table";
    previous = column;
  }
  return undefined;
}

/** Count the rows the reader sees, including soft wraps. The inner code stays full height even when its pre is clipped. */
export function foldedCodeLines(height: number, lineHeight: number): number | undefined {
  const lines = Math.round(height / lineHeight);
  return lines > 20 ? lines : undefined;
}
