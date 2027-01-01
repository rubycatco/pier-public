/**
 * What the daemon keeps of each session's channel guide and of the versions it was told (`guides/`, `releases/` in
 * its home) is for its own user only. Both are made so; these are the ones an earlier version made.
 *
 * Only the two directories change. Nobody else reaches a file in a directory they may not enter, so the files keep
 * their modes, and the home, which may be any directory `PIER_HOME` names, keeps its own.
 */

import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

export const GUIDES = "guides";
export const RELEASES = "releases";

export async function makeRecordsPrivate(pierHome: string): Promise<void> {
  await Promise.all([GUIDES, RELEASES].map((name) => makePrivate(join(pierHome, name))));
}

/** A link is not followed: what it leads to is not ours to change. */
async function makePrivate(directory: string): Promise<void> {
  try {
    const opened = await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      await opened.chmod(0o700);
    } finally {
      await opened.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    console.error(`${directory} could not be made readable by this user only.`, error);
  }
}
