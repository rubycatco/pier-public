/** Test support for called models: a repository to look at, and a runtime with no sandbox. Not for production code. */

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, link, mkdir, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

import type { OpenSessionOptions, RuntimeDriver } from "../runtime/runtimeSession.ts";

/** Of each test file its own: what carries a call's id is ended with it, wherever on the computer it was started. */
export const CALL_ID = randomUUID();
export const OTHER_CALL_ID = randomUUID();
/** gitleaks reads a `*key` field set to a string literal like this one as an API key. */
export const WEBAPP = "acme/webapp";

const run = promisify(execFile);

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await run("git", ["-c", "user.name=ada", "-c", "user.email=ada@example.com", ...args], { cwd });
  return stdout.trim();
}

/** A repository at `path` with one commit, whose remote is `key` on GitHub, which it cannot reach: no test may go there. Returns that commit. */
export async function repository(path: string, key = WEBAPP): Promise<string> {
  await mkdir(path, { recursive: true });
  await git(path, "init", "-q", "-b", "main");
  await appendFile(join(path, ".git", "config"), `[remote "origin"]\n\turl = git@github.com:${key}.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n[core]\n\tsshCommand = false\n`);
  return commitFile(path, "app.ts", "export const x = 1;\n");
}

export async function commitFile(path: string, name: string, text: string): Promise<string> {
  await writeFile(join(path, name), text);
  await git(path, "add", name);
  await git(path, "commit", "-q", "-m", name);
  return git(path, "rev-parse", "HEAD");
}

/** Makes a file one that is there and cannot be read, until what it returns is called. It is never missing: a look may come at any moment. */
export async function unreadable(file: string): Promise<() => Promise<void>> {
  await link(file, `${file}.aside`);
  await symlink(file, `${file}.loop`);
  await rename(`${file}.loop`, file);
  return () => rename(`${file}.aside`, file);
}

/** `driver` as a called model's process opens it, but without the sandbox, the model and the effort, which a scripted runtime cannot have; `opened` has what it was given. */
export function unsandboxed(driver: RuntimeDriver): { readonly driver: RuntimeDriver; readonly opened: OpenSessionOptions[] } {
  const opened: OpenSessionOptions[] = [];
  return {
    opened,
    driver: {
      ...driver,
      open(options, onEvent) {
        opened.push(options);
        const { execSandbox: _none, model: _model, effort: _effort, ...rest } = options;
        return driver.open(rest, onEvent);
      },
    },
  };
}
