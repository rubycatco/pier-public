/** Runs git for an agent's memory: what it answered is for the caller to judge, and nothing here throws unless asked to. */

import { execFile } from "node:child_process";

export interface Finished {
  /** Null when the process was killed or could not be started. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type Git = (args: readonly string[], timeout?: number, input?: string) => Promise<Finished>;

/** git in a directory, with an environment. */
export const gitIn =
  (cwd: string, env: NodeJS.ProcessEnv): Git =>
  (args, timeout, input = "") =>
    new Promise((resolve) => {
      const child = execFile("git", [...args], { cwd, env, timeout, maxBuffer: 16 * 1024 * 1024, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        resolve({ code, stdout, stderr: error !== null && code === null && stderr === "" ? error.message : stderr });
      });
      // A git that ended without reading it is told by its exit code.
      child.stdin?.on("error", () => undefined).end(input);
    });

export const firstLine = (finished: Finished): string =>
  finished.stderr
    .split("\n")
    .find((line) => line.trim() !== "" && !line.startsWith("hint:"))
    ?.replace(/^(fatal|error): /, "")
    .slice(0, 300) ?? "git gave no reason";

/** Runs git and fails with what it said when it did not succeed. */
export const must =
  (git: Git) =>
  async (args: readonly string[], timeout?: number, input?: string): Promise<string> => {
    const finished = await git(args, timeout, input);
    if (finished.code !== 0) throw new Error(`git ${args[0]}: ${firstLine(finished)}`);
    return finished.stdout.trim();
  };
