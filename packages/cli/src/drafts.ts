/**
 * Messages the Freshness Gate held back, kept until their author has read what
 * they missed and decides to send them as written or drop them. One draft per
 * conversation, in `draft.json` under the state directory: the Run's own
 * directory inside a Run, `~/.pier` otherwise. Nothing is stored on the server.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type Drafts = Record<string, { content: string; saved_at: string }>;

export function stateDirectory(env: NodeJS.ProcessEnv): string {
  return env.PIER_STATE_DIR ?? join(homedir(), ".pier");
}

const draftsFile = (directory: string): string => join(directory, "draft.json");

function load(directory: string): Drafts {
  try {
    return JSON.parse(readFileSync(draftsFile(directory), "utf8")) as Drafts;
  } catch {
    return {};
  }
}

function store(directory: string, drafts: Drafts): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeFileSync(draftsFile(directory), `${JSON.stringify(drafts, null, 2)}\n`, { mode: 0o600 });
}

export function loadDraft(directory: string, target: string): string | undefined {
  return load(directory)[target]?.content;
}

export function saveDraft(directory: string, target: string, content: string): void {
  store(directory, { ...load(directory), [target]: { content, saved_at: new Date().toISOString() } });
}

/** Removes the draft for the target. Returns whether there was one. */
export function dropDraft(directory: string, target: string): boolean {
  const { [target]: dropped, ...rest } = load(directory);
  if (dropped === undefined) return false;
  store(directory, rest);
  return true;
}
