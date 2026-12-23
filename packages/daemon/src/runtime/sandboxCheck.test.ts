import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { checkSandbox, checkSandboxOnce, type SandboxCheck } from "./sandboxCheck.ts";
import { sandboxedCommand, signalSandboxAvailable, type KeptRepository } from "./signalSandbox.ts";

const run = promisify(execFile);

let root: string;
let checkout: string;
let pierHome: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "pier-sandbox-check-test-")));
  checkout = join(root, "main checkout");
  pierHome = join(root, "home");
  const git = (...args: string[]) => run("git", ["-c", "user.name=ada", "-c", "user.email=ada@example.com", ...args], { cwd: root });
  await git("init", "-q", "-b", "main", checkout);
  await git("-C", checkout, "commit", "-q", "--allow-empty", "-m", "one");
  await git("-C", checkout, "worktree", "add", "-q", "-b", "pier/T-1", join(pierHome, "worktrees", "T-1", "keel"));
});
afterEach(async () => {
  await chmod(checkout, 0o755).catch(() => {});
  await rm(root, { recursive: true, force: true });
});

/** A stand-in for the sandbox: `script` is run as the sandbox's wrapper is, as `-c <tries> sh <pid> <files...>`. */
const wrapper = (script: string) => async (): Promise<string> => {
  const path = join(root, "wrapper");
  await writeFile(path, `#!/bin/sh\n${script}\n`, { mode: 0o700 });
  return path;
};

const SIGNALS = "signal processes outside it";

describe("the check of the sandbox Runs are put in (T-1604)", { timeout: 30_000 }, () => {
  it("finds a sandbox that refuses nothing, takes away what it wrote, and tries the checkouts the rules were made from", async () => {
    let given: readonly KeptRepository[] | undefined;
    const found = await checkSandbox({
      pierHome,
      sandboxed: async (place) => {
        given = place.repositories;
        return "/bin/sh";
      },
    });
    expect(found).toEqual({ open: [SIGNALS, `write in the main checkout ${checkout}`], checkouts: 1 });
    expect(given?.map((repository) => repository.checkout)).toEqual([checkout]);
    expect(await readdir(checkout)).toEqual([".git"]);
  });

  it("tells a refused write from a signal let through", async () => {
    await chmod(checkout, 0o555);
    expect(await checkSandbox({ pierHome, sandboxed: async () => "/bin/sh" })).toEqual({ open: [SIGNALS], checkouts: 1 });
  });

  it("does not take a checkout or a process that went for a refusal", async () => {
    const found = await checkSandbox({ pierHome, sandboxed: wrapper(`kill -KILL "$4"; sleep 0.2; rm -rf '${checkout}'; exec /bin/sh "$@"`) });
    expect(found.open).toEqual([]);
    expect(found.checkouts).toBe(0);
    expect(found.incomplete).toBe("the process to signal had ended; 1 main checkout was gone");
  });

  it("keeps what was let through when the rest takes too long, and says why a sandbox did not start", async () => {
    // Says that the signal went, and hangs at the files until it is ended.
    const ending = new AbortController();
    const said = join(root, "said");
    const checking = checkSandbox({ pierHome, signal: ending.signal, sandboxed: wrapper(`echo started; kill -CONT "$4" && echo signal open; touch '${said}'; exec sleep 60`) });
    await vi.waitFor(() => access(said), { timeout: 20_000 });
    ending.abort();
    expect(await checking).toEqual({ open: [SIGNALS], checkouts: 0, incomplete: expect.stringContaining("aborted") });

    const refused = await checkSandbox({ pierHome, sandboxed: wrapper("echo 'sandbox_apply: Operation not permitted' >&2; exit 71") });
    expect(refused).toEqual({ open: [], checkouts: 0, incomplete: "sandbox_apply: Operation not permitted" });
  });

  it.runIf(signalSandboxAvailable())("holds with the sandbox Runs get (macOS, outside another sandbox)", async ({ skip }) => {
    const starts = await run("/usr/bin/sandbox-exec", ["-p", "(version 1)(allow default)", "/usr/bin/true"]).then(() => true, () => false);
    if (!starts) skip("no sandbox starts here: this test runs inside another sandbox, as in a Run");
    expect(await checkSandbox({ pierHome, sandboxed: sandboxedCommand })).toEqual({ open: [], checkouts: 1 });
    await mkdir(join(root, "empty"));
    expect(await checkSandbox({ pierHome: join(root, "empty") })).toEqual({ open: [], checkouts: 0 });
  });
});

describe("what the daemon says of it", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each<[string, SandboxCheck, { log: string[]; info: string[]; told: number }]>([
    ["holds", { open: [], checkouts: 2 }, { log: [], info: ["Checked the sandbox of Runs here: it refuses signals to processes outside it and writes in 2 main checkouts."], told: 0 }],
    ["holds, with no checkout to keep", { open: [], checkouts: 0 }, { log: [], info: ["Checked the sandbox of Runs here: it refuses signals to processes outside it."], told: 0 }],
    [
      "is open, and the rest was not tried",
      { open: [SIGNALS], checkouts: 0, incomplete: "slow" },
      { log: [`THE SANDBOX OF RUNS HERE IS OPEN: a Run can ${SIGNALS} (T-1604).`, "The sandbox of Runs here could not be checked in full: slow"], info: [], told: 1 },
    ],
    ["could not be tried", { open: [], checkouts: 0, incomplete: "slow" }, { log: ["The sandbox of Runs here could not be checked in full: slow"], info: [], told: 0 }],
  ])("%s", async (_name, found, said) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const onOpen = vi.fn();
    checkSandboxOnce({ pierHome, onOpen, check: async () => found });
    await vi.waitFor(() => expect([...log.mock.calls, ...info.mock.calls].flat()).toEqual([...said.log, ...said.info]));
    expect(onOpen).toHaveBeenCalledTimes(said.told);
  });

  it("is cut short, without a word, when the daemon closes", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const check = checkSandboxOnce({ pierHome, onOpen: () => {}, check: ({ signal }) => new Promise((_done, fail) => signal?.addEventListener("abort", () => fail(new Error("closed")))) });
    await check.close();
    expect(log).not.toHaveBeenCalled();
  });
});
