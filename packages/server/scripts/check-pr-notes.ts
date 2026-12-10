import { readFileSync } from "node:fs";

import { notesFromBody } from "./prepare-release.ts";

const pr: { number: number; body: string | null } = JSON.parse(readFileSync(0, "utf8"));
try {
  notesFromBody(pr.body ?? "");
} catch (error) {
  console.error(`PR #${pr.number}: ${(error as Error).message}`);
  console.error("Use the heading '## User-visible changes' in the PR body. Under it, write one '- ' bullet per change or put 'None' on its own line for internal work.");
  process.exitCode = 1;
}
