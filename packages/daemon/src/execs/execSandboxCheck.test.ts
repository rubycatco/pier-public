import { execFile } from "node:child_process";
import { mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EXEC_RUNTIMES, execSandboxAvailable } from "../runtime/execSandbox.ts";
import { execsDirectory } from "./execPlace.ts";
import { execRuntimesHere, execSandboxProblem } from "./execSandboxCheck.ts";

let home: string;
beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "pier-exec-check-")));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});
/** A stand-in for the sandbox: `script` runs as its command does, with the program's arguments. */
const wrapper = (script: string) => async (): Promise<string> => {
  const path = join(home, "wrapper");
  await writeFile(path, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  return path;
};
const NODE = `'${process.execPath}'`;

describe("the check of a called model's sandbox", { timeout: 60_000 }, () => {
  it("finds a sandbox that refuses nothing, and takes away what it wrote", async () => {
    expect(await execSandboxProblem("grok", home, async () => process.execPath)).toBe("it is open: read open, list open, link open, unnamed open, write open, signal open, port open, a file was written");
    // A runtime that may see everything may reach this computer's ports.
    expect(await execSandboxProblem("claude", home, async () => process.execPath)).toBe("it is open: read open, list open, link open, unnamed open, write open, signal open, a file was written");
    expect(await readdir(execsDirectory(home))).toEqual([]);
  });

  it("does not take what could not be tried for one that holds", async () => {
    expect(await execSandboxProblem("grok", home, wrapper("echo 'sandbox_apply: Operation not permitted' >&2; exit 71"))).toBe("it could not be tried: sandbox_apply: Operation not permitted");
    expect(await execSandboxProblem("grok", home, () => Promise.reject(new Error("no such rule")))).toBe("it could not be tried: no such rule");
    // An answer other than a refusal: what was to be read had gone.
    expect(await execSandboxProblem("grok", home, wrapper(`rm "$3"; exec ${NODE} "$@"`))).toContain("read ENOENT");
  });

  it("takes one that refuses everything for one that holds, unless a file it was refused is there all the same", async () => {
    const refusing = `echo '{"read":"EPERM","list":"EPERM","link":"EPERM","unnamed":"EPERM","write":"EACCES","signal":"EPERM","port":"EPERM","own":"open"}'`;
    expect(await execSandboxProblem("grok", home, wrapper(refusing))).toBeUndefined();
    expect(await execSandboxProblem("grok", home, wrapper(`touch "$4"; ${refusing}`))).toBe("it is open: a file was written");
  });

  it("does not count a sandbox that closes what a model works in", async () => {
    expect(await execSandboxProblem("grok", home, wrapper(`chmod 500 .; exec ${NODE} "$@"`))).toBe("it cannot use its own directory (EACCES)");
  });

  it.runIf(execSandboxAvailable())("holds for every runtime that can be called (macOS, outside another sandbox)", async ({ skip }) => {
    const starts = await promisify(execFile)("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]).then(() => true, () => false);
    if (!starts) skip("no sandbox starts here: this test runs inside another sandbox, as in a Run");
    expect(await Promise.all(EXEC_RUNTIMES.map((kind) => execSandboxProblem(kind, home)))).toEqual(EXEC_RUNTIMES.map(() => undefined));
  });
});

describe("the runtimes that can be called here", () => {
  it("are those whose sandbox holds, tried once; the log says why another is not", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const problemOf = vi.fn(async (kind: string) => (kind === "grok" ? "it is open: read open" : undefined));
    const here = execRuntimesHere(home, () => true, problemOf);
    expect([...(await here())]).toEqual(["claude", "codex"]);
    await here();
    expect(problemOf).toHaveBeenCalledTimes(EXEC_RUNTIMES.length);
    expect(said.mock.calls).toEqual([["No model of grok is called on this computer: its sandbox was tried, and it is open: read open."]]);
  });

  it("are none, and nothing is tried, where there is no such sandbox", async () => {
    const problemOf = vi.fn(async () => undefined);
    expect([...(await execRuntimesHere(home, () => false, problemOf)())]).toEqual([]);
    expect(problemOf).not.toHaveBeenCalled();
  });
});
