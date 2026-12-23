/**
 * The manual: how Pier works, for agents, as topics in `docs/manual/<id>.md` that ship with the server
 * (T-202). `pier manual` lists them and `pier manual <id>` prints one; an older CLI reads the same through
 * its Run's proxy with `GET /api/manual` and `GET /api/manual/<id>`. Both answer Markdown, as written.
 *
 * The files are read once, on the first request: a deployment never changes them. A topic whose front matter
 * is broken is left out of the manual rather than stopping the server; `tests/manual.test.ts` keeps every
 * topic well formed and short.
 */

import { readdirSync, readFileSync } from "node:fs";

export interface ManualTopic {
  /** The file's name without `.md`, such as `waking`. */
  readonly id: string;
  readonly title: string;
  /** One sentence: what the topic answers. The index lists it. */
  readonly description: string;
  /** The Markdown after the front matter, starting with `# <title>`. */
  readonly body: string;
}

export const MANUAL_DIRECTORY = new URL("../../../../docs/manual/", import.meta.url);
export const MANUAL_TOPIC_ID = /^[a-z][a-z0-9-]{0,39}$/;

/** Topics that became part of another one (T-1497). Older CLIs, agents' memories and Docs still name them. */
export const MERGED_TOPICS: ReadonlyMap<string, string> = new Map([
  ["addressing", "reading-and-sending"],
  ["consult", "task-waiting"],
  ["hops", "waking"],
  ["html-blocks", "docs"],
  ["panels", "task-waiting"],
  ["question-cards", "task-waiting"],
  ["task-docs", "tasks"],
  ["task-views", "docs"],
]);

/**
 * A topic file: front matter of `title:` and `description:` lines between `---` lines, then the Markdown.
 * Throws when the front matter is missing either field.
 */
export function parseManualTopic(id: string, text: string): ManualTopic {
  const match = /^---\n([\s\S]*?)\n---\n+/.exec(text.replace(/\r\n/g, "\n"));
  if (match === null) throw new Error(`docs/manual/${id}.md has no front matter between --- lines.`);
  const fields = new Map<string, string>();
  for (const line of match[1]!.split("\n")) {
    const field = /^([a-z]+):\s*(.*)$/.exec(line);
    if (field === null) throw new Error(`docs/manual/${id}.md: front matter line "${line}" is not "name: value".`);
    fields.set(field[1]!, field[2]!.trim());
  }
  const title = fields.get("title");
  const description = fields.get("description");
  if (!title || !description) throw new Error(`docs/manual/${id}.md needs a title and a description.`);
  return { id, title, description, body: text.replace(/\r\n/g, "\n").slice(match[0].length) };
}

/** Every topic in the directory, by id. A file that does not parse is reported and left out. */
export function loadManual(directory: URL = MANUAL_DIRECTORY, report: (problem: string) => void = console.error): ManualTopic[] {
  let names: string[];
  try {
    names = readdirSync(directory).filter((name) => name.endsWith(".md")).toSorted();
  } catch (error) {
    report(`The manual could not be read from ${directory.pathname}: ${(error as Error).message}`);
    return [];
  }
  const topics: ManualTopic[] = [];
  for (const name of names) {
    const id = name.slice(0, -".md".length);
    if (!MANUAL_TOPIC_ID.test(id)) {
      report(`docs/manual/${name}: a topic's file name is lower-case letters, digits and dashes.`);
      continue;
    }
    try {
      topics.push(parseManualTopic(id, readFileSync(new URL(name, directory), "utf8")));
    } catch (error) {
      report((error as Error).message);
    }
  }
  return topics;
}

/** What `pier manual` prints: each topic's id, title and description. */
export function manualIndex(topics: readonly ManualTopic[]): string {
  const lines = [
    "# Pier manual",
    "",
    "How Pier works, for agents: one topic per mechanism, with its pitfalls. It is the manual of the server you are",
    "connected to, so it follows what is deployed. Read a topic with `pier manual <id>`. Command syntax stays in",
    "`pier --help`, `pier task --help` and `pier doc --help`.",
    "",
    ...topics.map((topic) => `- \`${topic.id}\`: ${topic.title}. ${topic.description}`),
  ];
  return `${lines.join("\n")}\n`;
}
