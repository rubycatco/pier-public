/**
 * Messages the Freshness Gate held back, kept until their author has read what
 * they missed and decides to send them as written or drop them. One draft per
 * conversation, in `draft.json` under the state directory: the Run's own
 * directory inside a Run, `~/.pier` otherwise. Nothing is stored on the server.
 */

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface Draft {
  readonly content: string;
  readonly saved_at: string;
}

type Drafts = Record<string, Draft>;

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

/** Replaces the file in one step: another `pier` reading it meanwhile never finds half of it, and takes it for empty. */
function store(directory: string, drafts: Drafts): void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const next = `${draftsFile(directory)}.${process.pid}`;
  try {
    writeFileSync(next, `${JSON.stringify(drafts, null, 2)}\n`, { mode: 0o600 });
    renameSync(next, draftsFile(directory));
  } catch (error) {
    rmSync(next, { force: true });
    throw error;
  }
}

export function loadDraft(directory: string, target: string): Draft | undefined {
  return load(directory)[target];
}

export function saveDraft(directory: string, target: string, content: string): void {
  store(directory, { ...load(directory), [target]: { content, saved_at: new Date().toISOString() } });
}

/**
 * Removes the draft for the target, and returns whether there was one. With `only`, a draft kept since that one was
 * loaded stays: it is another message, which nobody has sent.
 */
export function dropDraft(directory: string, target: string, only?: Draft): boolean {
  const { [target]: dropped, ...rest } = load(directory);
  if (dropped === undefined) return false;
  if (only !== undefined && (dropped.content !== only.content || dropped.saved_at !== only.saved_at)) return false;
  store(directory, rest);
  return true;
}
