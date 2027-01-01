/**
 * How git signs in to the server when agents' memory is exchanged: a configuration file that only this user can read, named to
 * git by `GIT_CONFIG_GLOBAL`. Not a variable and not an argument: any process of the same user can read those of another,
 * whatever sandbox it is in (runtime/execSandbox.ts), while the daemon's state directory is closed to a called model.
 *
 * One file for a daemon and all its agents, `<pierHome>/memory/remote.config`. It is there only while a daemon that has
 * exchanged some memory runs: what a daemon that was killed left, perhaps of an earlier pairing, goes before anything reads it.
 */

import { randomUUID } from "node:crypto";
import { mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface MemorySignIn {
  /** The file, there once `ready` has resolved. */
  readonly path: string;
  /** Writes the file, the first time it is asked. Rejects when that cannot be done, and tries again when asked again: git is not to be run then. */
  ready(): Promise<void>;
  /** Takes away what an earlier daemon left. Only for the daemon that holds the home, before the first `ready`. */
  clear(): Promise<void>;
  /** Takes the file away, and writes none from then on. */
  close(): Promise<void>;
}

const FILE = "remote.config";

/** `value` as git's configuration reads it back, whatever is in it. */
const quoted = (value: string): string => `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("\n", "\\n")}"`;

/** For the daemon whose state directory is `pierHome`; `authorization` is the value of the header of that name. */
export function memorySignIn(pierHome: string, authorization: string): MemorySignIn {
  const directory = join(pierHome, "memory");
  const path = join(directory, FILE);
  let written: Promise<void> | undefined;
  let closed = false;

  const write = async (): Promise<void> => {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    // Beside it, made anew, and then put in its place: never half written, nor with the mode of a file that was there.
    const temporary = `${path}.${randomUUID()}`;
    try {
      await writeFile(temporary, `[http]\n\textraHeader = ${quoted(`Authorization: ${authorization}`)}\n`, { mode: 0o600, flag: "wx" });
      await rename(temporary, path);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  };

  const clear = async (): Promise<void> => {
    try {
      const left = (await readdir(directory)).filter((name) => name === FILE || name.startsWith(`${FILE}.`));
      await Promise.all(left.map((name) => rm(join(directory, name), { force: true })));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error(`Taking away ${path}, which signs in to the server, failed:`, error);
    }
  };

  return {
    path,
    ready() {
      if (closed) return Promise.reject(new Error("the daemon is stopping"));
      written ??= write().catch((error: unknown) => {
        written = undefined;
        throw error;
      });
      return written;
    },
    clear,
    async close() {
      closed = true;
      await written?.catch(() => undefined);
      await clear();
    },
  };
}
