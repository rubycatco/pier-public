/**
 * The key a Run's commands sign in to the daemon's proxy with. It is read from the file the daemon wrote it to, and passed on in
 * no environment and no argument: any process of the same user can read those.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { RUN_AUTHORIZATION_FILE } from "@pier/shared/protocol";

/** Where the key of the Run this command is in should be; undefined when the Run's directory is not known. */
const runAuthorizationPath = (env: NodeJS.ProcessEnv): string | undefined =>
  env.PIER_STATE_DIR === undefined || env.PIER_STATE_DIR === "" ? undefined : join(env.PIER_STATE_DIR, RUN_AUTHORIZATION_FILE);

/** The key itself; undefined when its file cannot be read or holds something else. */
export function runToken(env: NodeJS.ProcessEnv): string | undefined {
  const path = runAuthorizationPath(env);
  if (path === undefined) return undefined;
  try {
    return /^Authorization: Bearer (\S+)\n?$/.exec(readFileSync(path, "utf8"))?.[1];
  } catch {
    return undefined;
  }
}

/** Why there is no key, for whoever ran the command. Never a reason to sign in as anyone else. */
export function keyMissing(env: NodeJS.ProcessEnv): string {
  const path = runAuthorizationPath(env);
  return path === undefined
    ? "PIER_STATE_DIR is not set. Inside a Run the daemon provides it; do not unset it."
    : `This Run's key cannot be read from ${path}. The daemon writes it there when the Run starts; do not move or change it.`;
}
