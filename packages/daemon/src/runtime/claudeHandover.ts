/**
 * Brings a session of one Claude account to another on this computer (T-2322), so that the other can go on with a copy of
 * it. Claude Code keeps a session as one file, `projects/<directory>/<id>.jsonl` in the account's folder, and the long
 * outputs it left out of it in `<id>/tool-results`. Those are copied and nothing else: no sign-in, no settings, no other
 * session. The account they came from keeps its own as it was.
 *
 * The copy has the old id only as a file. The session that goes on is a fork with an id of its own (`OpenSessionOptions.fork`),
 * so the headers and the `metadata` of its requests carry that one. The conversation itself still names the old ones: with
 * a subscription Claude Code tells the model in every session where its temporary folder is, and that path has the id
 * (T-2324:8). It is sent as it was said: an agent goes by the paths it has read there.
 */

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, copyFile, lstat, mkdir, readdir, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

type Environment = Readonly<Record<string, string | null | undefined>>;

/** Claude Code's own folder for a process with these changes to the daemon's environment. */
export function claudeFolder(changes: Environment): string {
  const { CLAUDE_CONFIG_DIR: given, HOME: home } = { ...process.env, ...changes };
  return given == null || given === "" ? join(home == null || home === "" ? homedir() : home, ".claude") : given;
}

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu;

/** `undefined` for what is not there. Any other trouble is thrown. */
const unlessMissing = (error: NodeJS.ErrnoException): undefined => {
  if (error.code !== "ENOENT") throw error;
};
/** What is at `path` itself, a symbolic link not being what it leads to. */
const at = (path: string) => lstat(path).catch(unlessMissing);
const entriesOf = async (directory: string) => (await readdir(directory, { withFileTypes: true }).catch(unlessMissing)) ?? [];

/** Copies one file so that it is there whole or not at all, for its owner alone. A clone where the disk can. */
async function copyWhole(from: string, to: string): Promise<void> {
  const unfinished = `${to}.${randomUUID()}.tmp`;
  try {
    await copyFile(from, unfinished, constants.COPYFILE_FICLONE);
    await chmod(unfinished, 0o600);
    await rename(unfinished, to);
  } finally {
    await rm(unfinished, { force: true });
  }
}

/**
 * Copies session `id` from the Claude folder `from` to the folder `to`. Answers why it could not, or undefined once it
 * is there. Symbolic links are not followed: they may lead out of the account's folder.
 */
export async function copyClaudeSession(id: string, from: string, to: string): Promise<string | undefined> {
  if (!SESSION_ID.test(id)) return "it is not named as Claude Code names its sessions";
  const directories = (await entriesOf(join(from, "projects"))).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  const files = await Promise.all(directories.map((name) => at(join(from, "projects", name, `${id}.jsonl`))));
  const found = directories.filter((_name, index) => files[index]?.isFile() === true);
  const [directory] = found;
  if (directory === undefined) return "it is not in that account's folder any more";
  if (found.length > 1) return "that account's folder has it more than once";

  const [source, target] = [join(from, "projects", directory), join(to, "projects", directory)];
  await mkdir(target, { recursive: true, mode: 0o700 });
  // The owner may have linked the two folders: then it is there, and copied onto itself it could be lost.
  if ((await realpath(source)) === (await realpath(target))) return undefined;
  const its = (await at(join(source, id)))?.isDirectory() === true && (await at(join(source, id, "tool-results")))?.isDirectory() === true;
  const outputs = its ? (await entriesOf(join(source, id, "tool-results"))).filter((entry) => entry.isFile()) : [];
  if (outputs.length > 0) await mkdir(join(target, id, "tool-results"), { recursive: true, mode: 0o700 });
  for (const { name } of outputs) await copyWhole(join(source, id, "tool-results", name), join(target, id, "tool-results", name));
  // Last: the session is there once all of it is.
  await copyWhole(join(source, `${id}.jsonl`), join(target, `${id}.jsonl`));
  return undefined;
}
