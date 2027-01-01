/** Ends every called model on this computer, for when no daemon is to go on with them (`pier daemon uninstall`). */

import { readdir, rm } from "node:fs/promises";

import { UUID_PATTERN } from "@pier/shared/protocol";

import { endExecProcesses } from "./endExec.ts";
import { execPlace, execsDirectory } from "./execPlace.ts";

/** Says how many were at work. Nobody is told what they wrote: the server waits no longer than one may run. */
export async function endExecs(pierHome: string): Promise<number> {
  const ids = (await readdir(execsDirectory(pierHome)).catch(() => [])).filter((id) => UUID_PATTERN.test(id));
  const ended = await Promise.all(ids.map((id) => endExecProcesses(id, execPlace(pierHome, id))));
  await Promise.all(ids.map((id) => rm(execPlace(pierHome, id).root, { recursive: true, force: true }).catch(() => undefined)));
  return ended.filter(Boolean).length;
}
