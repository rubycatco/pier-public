// The commit a change goes onto, for the tests that compare the two, and the reasons a change gives for growing.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("..", import.meta.url));

const output = (...args: string[]): string =>
  execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 64 * 1024 * 1024 });

export const git = (...args: string[]): string => output(...args).trim();

/** A file as it is at a commit; undefined when it is not there. */
export function fileAt(commit: string, path: string): string | undefined {
  try {
    return output("show", `${commit}:${path}`);
  } catch {
    return undefined;
  }
}

/** The commit this change goes onto: on a pull request the first parent of the merge commit CI checks out, on a push the previous head. */
export function targetBranch(): string | undefined {
  try {
    if (process.env.GITHUB_EVENT_NAME === "pull_request") {
      const [, first, second] = git("rev-list", "--parents", "-n", "1", "HEAD").split(" ");
      return second ? first : git("merge-base", "HEAD", `origin/${process.env.GITHUB_BASE_REF}`);
    }
    if (process.env.GITHUB_EVENT_NAME === "push") {
      return (JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, "utf8")) as { before: string }).before;
    }
    return git("merge-base", "HEAD", "origin/main");
  } catch {
    return undefined;
  }
}

/**
 * The commit whose sizes a change is held to (T-1603). None on a push to main: the pull request was judged, and two
 * that each fit must not stop a deployment together.
 */
export const sizeBase = (): string | undefined => (process.env.GITHUB_EVENT_NAME === "push" ? undefined : targetBranch());

const REASON = /^Size-Grows: (\S+): (\S.*)$/gm;

/** What commit messages say grows for a reason, by its name: `Size-Grows: packages/daemon/src/daemon.ts: why`. */
export const reasonsIn = (messages: string): ReadonlyMap<string, string> =>
  new Map([...messages.matchAll(REASON)].map((match) => [match[1]!, match[2]!.trim()]));

export const reasonsSince = (base: string): ReadonlyMap<string, string> => reasonsIn(git("log", "--format=%B", `${base}..HEAD`));

/** How to say why, for the message of a test that found something grown too much. */
export const askForReason = (name: string): string =>
  `or say why it has to grow on a line of a commit message in this change: "Size-Grows: ${name}: <why>"`;
