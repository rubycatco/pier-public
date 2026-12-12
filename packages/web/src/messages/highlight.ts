/**
 * The grammars that colour code in Markdown, a chunk of its own: only
 * `CodeBlock` imports it, and only once a block in one of these languages is
 * shown. Its result is a tree of text in `<span class="hljs-…">`, never HTML
 * to parse: what the code says stays text.
 */

import bash from "highlight.js/lib/languages/bash";
import css from "highlight.js/lib/languages/css";
import diff from "highlight.js/lib/languages/diff";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import go from "highlight.js/lib/languages/go";
import ini from "highlight.js/lib/languages/ini";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import kotlin from "highlight.js/lib/languages/kotlin";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import ruby from "highlight.js/lib/languages/ruby";
import rust from "highlight.js/lib/languages/rust";
import shell from "highlight.js/lib/languages/shell";
import sql from "highlight.js/lib/languages/sql";
import swift from "highlight.js/lib/languages/swift";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import { createLowlight } from "lowlight";

export const GRAMMARS = {
  bash,
  css,
  diff,
  dockerfile,
  go,
  ini,
  java,
  javascript,
  json,
  kotlin,
  markdown,
  python,
  ruby,
  rust,
  shell,
  sql,
  swift,
  typescript,
  xml,
  yaml,
} as const;

const lowlight = createLowlight(GRAMMARS);

/** The code coloured by `grammar`, or undefined when that grammar is not here or fails on it. */
export function highlight(source: string, grammar: string): ReturnType<typeof lowlight.highlight> | undefined {
  if (!lowlight.registered(grammar)) return undefined;
  try {
    return lowlight.highlight(grammar, source);
  } catch {
    return undefined;
  }
}
