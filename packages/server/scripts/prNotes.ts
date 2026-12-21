// The `## User-visible changes` section of a pull request's body, as releases freeze it (prepare-release.ts) and as
// the required concept-budget job of the pr-risk workflow checks it (check-pr-notes.ts, T-1391). That job runs
// without installing dependencies, so this module imports nothing at run time.

import type { ReleasePullRequest } from "../src/release.ts";

export type Notes = ReleasePullRequest["notes"];

export function decodeNotes(lines: string[]): Notes {
  return lines.map((line) => {
    if (!line.trim()) throw new Error("An empty bullet needs text.");
    if (!line.startsWith("[agent]")) return { text: line };
    const text = line.slice("[agent]".length).trim();
    if (!text) throw new Error("An [agent] bullet needs text.");
    return { text, audience: "agent" };
  });
}

const meansNone = (line: string) => /^(none|无)\.?$/i.test(line);

export function notesFromBody(body: string): Notes {
  const lines = body.replace(/<!--[\s\S]*?-->/g, "").split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+User-visible changes\s*$/i.test(line));
  if (start < 0) throw new Error("Missing the User-visible changes heading.");
  const bullets: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}\s|^---\s*$/.test(line)) break;
    if (!line.trim()) continue;
    const bullet = /^\s*[-*]\s+(.+)/.exec(line);
    if (bullet) bullets.push(bullet[1]!.trim());
    else if (/^\s+\S/.test(line) && bullets.length) bullets[bullets.length - 1] += " " + line.trim();
    else if (meansNone(line.trim())) bullets.push("None");
    else throw new Error("Write one bullet per change, or None.");
  }
  if (bullets.length === 1 && meansNone(bullets[0]!)) return [];
  if (!bullets.length || bullets.some(meansNone)) throw new Error("Write user-visible changes or explicitly write None.");
  return decodeNotes(bullets);
}
