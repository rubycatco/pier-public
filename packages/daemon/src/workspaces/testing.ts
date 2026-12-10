/** Throwaway git repositories for tests, made with git itself and independent of the machine's git configuration. */

import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@pier.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@pier.invalid",
};

/** Runs git in `cwd` and resolves to what it printed. */
export const git = async (cwd: string, ...args: string[]): Promise<string> => (await exec("git", args, { cwd, env: GIT_ENV })).stdout.trim();

/** Makes `directory` a repository with one commit on `main`: `src/clock.ts`, and a `.gitignore` for `node_modules`. */
export async function makeRepository(directory: string): Promise<string> {
  await mkdir(join(directory, "src"), { recursive: true });
  await git(directory, "init", "--quiet", "--initial-branch", "main");
  await writeFile(join(directory, "src", "clock.ts"), "export const now = () => Date.now();\n");
  await writeFile(join(directory, ".gitignore"), "node_modules\n");
  await git(directory, "add", ".");
  await git(directory, "commit", "--quiet", "-m", "first");
  return directory;
}

/** Writes the file and commits it; resolves to the commit. */
export async function commitFile(directory: string, file: string, content: string): Promise<string> {
  await writeFile(join(directory, file), content);
  await git(directory, "add", file);
  await git(directory, "commit", "--quiet", "-m", `change ${file}`);
  return git(directory, "rev-parse", "HEAD");
}
