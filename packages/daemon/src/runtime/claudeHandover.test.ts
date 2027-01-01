import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ACCOUNT_NOT_SAID, CLAUDE_ACCOUNT_CHANGED, CLAUDE_ACCOUNT_UNCONFIRMED, SESSION_NOT_CARRIED } from "@pier/shared/protocol";

import { onClaudeAccount } from "./claudeAccounts.ts";
import { claudeFolder, copyClaudeSession } from "./claudeHandover.ts";
import { ResumeTargetMissingError, RuntimeRefusedError, type OpenSessionOptions, type RuntimeDriver, type SignedIn } from "./runtimeSession.ts";

// Skip the pause before Claude Code is asked a second time.
vi.mock("node:timers/promises", () => ({ setTimeout: async () => {} }));

const ID = "3f2a7c10-5b64-4e8e-9d2f-0a1b2c3d4e5f";
const OTHER_ID = "3f2a7c10-5b64-4e8e-9d2f-0a1b2c3d4e60";
const PROJECT = "-work-app";
const TALK = '{"type":"user","message":"hello"}\n';

let home: string;
let from: string;
let to: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-handover-"));
  [from, to] = [join(home, "runtimes", "claude", "team-1"), join(home, "runtimes", "claude", "team-2")];
  await mkdir(join(from, "projects", PROJECT, ID, "tool-results"), { recursive: true });
  await mkdir(to, { recursive: true });
  await writeFile(join(from, "projects", PROJECT, `${ID}.jsonl`), TALK);
  await writeFile(join(from, "projects", PROJECT, ID, "tool-results", "long.txt"), "a long output");
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

const filesIn = async (folder: string): Promise<string[]> =>
  (await readdir(folder, { recursive: true, withFileTypes: true })).filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name).slice(folder.length + 1)).toSorted();
const THE_SESSION = [`projects/${PROJECT}/${ID}.jsonl`, `projects/${PROJECT}/${ID}/tool-results/long.txt`].toSorted();

describe("copying a session to another account's folder", () => {
  it("takes the session and its long outputs and nothing else, for the owner alone, and leaves the original", async () => {
    // What must never move: a sign-in, settings, another session, what a sub-agent said.
    await writeFile(join(from, ".credentials.json"), "secret");
    await writeFile(join(from, "settings.json"), "{}");
    await writeFile(join(from, "projects", PROJECT, `${OTHER_ID}.jsonl`), TALK);
    await mkdir(join(from, "projects", PROJECT, ID, "subagents"));
    await writeFile(join(from, "projects", PROJECT, ID, "subagents", "agent-1.jsonl"), TALK);
    await chmod(join(from, "projects", PROJECT, `${ID}.jsonl`), 0o644);
    const before = await filesIn(from);

    expect(await copyClaudeSession(ID, from, to)).toBeUndefined();
    expect(await filesIn(to)).toEqual(THE_SESSION);
    expect(await readFile(join(to, "projects", PROJECT, `${ID}.jsonl`), "utf8")).toBe(TALK);
    expect((await stat(join(to, "projects", PROJECT, `${ID}.jsonl`))).mode & 0o777).toBe(0o600);
    expect(await filesIn(from)).toEqual(before);

    // Again, after more was said there: as it is now.
    await writeFile(join(from, "projects", PROJECT, `${ID}.jsonl`), TALK + TALK);
    expect(await copyClaudeSession(ID, from, to)).toBeUndefined();
    expect(await readFile(join(to, "projects", PROJECT, `${ID}.jsonl`), "utf8")).toBe(TALK + TALK);
    expect(await filesIn(to)).toEqual(THE_SESSION);
  });

  it("says why it cannot, and copies nothing: no such session, two of them, no session's name, or a link", async () => {
    expect(await copyClaudeSession(OTHER_ID, from, to)).toContain("not in that account's folder");
    expect(await copyClaudeSession(`../${ID}`, from, to)).toContain("not named as");
    expect(await copyClaudeSession(ID, join(home, "nowhere"), to)).toContain("not in that account's folder");
    await symlink(join(from, "projects", PROJECT, `${ID}.jsonl`), join(from, "projects", PROJECT, `${OTHER_ID}.jsonl`));
    expect(await copyClaudeSession(OTHER_ID, from, to)).toContain("not in that account's folder");
    await mkdir(join(from, "projects", "-elsewhere"));
    await writeFile(join(from, "projects", "-elsewhere", `${ID}.jsonl`), TALK);
    expect(await copyClaudeSession(ID, from, to)).toContain("more than once");
    expect(await filesIn(to)).toEqual([]);
  });

  it("leaves it as it is where the owner linked the two folders", async () => {
    await symlink(join(from, "projects"), join(to, "projects"));
    expect(await copyClaudeSession(ID, from, to)).toBeUndefined();
    expect(await readFile(join(from, "projects", PROJECT, `${ID}.jsonl`), "utf8")).toBe(TALK);
  });

  it("knows Claude Code's folder from its environment", () => {
    expect(claudeFolder({ CLAUDE_CONFIG_DIR: "/a/b" })).toBe("/a/b");
    expect(claudeFolder({ CLAUDE_CONFIG_DIR: null, HOME: "/home/ada" })).toBe("/home/ada/.claude");
    expect(claudeFolder({ CLAUDE_CONFIG_DIR: null, HOME: null })).toBe(join(homedir(), ".claude"));
  });
});

const as = (who: string): SignedIn => ({ ok: true, who });

describe("a session opened on another account than it was begun on", () => {
  const [ONE, TWO] = [{ name: "team-1", who: "bob" }, { name: "team-2", who: "alice" }];
  /** Opens the session of `team-1` on `team-2`, with these people signed in; says what was opened, or the refusal. */
  async function handedOver(people: Record<string, SignedIn>, { source = ONE, fails }: { source?: typeof ONE; fails?: Error } = {}) {
    const opened: OpenSessionOptions[] = [];
    const driver: RuntimeDriver = {
      signedIn: async ({ env }) => people[String(env.CLAUDE_CONFIG_DIR).split("/").at(-1) ?? ""] ?? { ok: false, problem: "signed_out", reason: "Nobody is signed in to it." },
      open: async (options) => {
        opened.push(options);
        throw fails ?? new Error("not run in this test");
      },
    };
    const error: unknown = await onClaudeAccount(driver, home, TWO)
      .open({ cwd: home, env: { KEEP: "1" }, systemPrompt: "", resume: ID, resumeAccount: source }, () => {})
      .catch((thrown: unknown) => thrown);
    return { opened, code: error instanceof RuntimeRefusedError ? error.failure : undefined, reason: (error as Error).message };
  }
  const BOTH = { "team-1": as("bob"), "team-2": as("alice") };

  it("is copied and forked there, and the runtime is told of no other account", async () => {
    const { opened } = await handedOver(BOTH);
    expect(opened).toEqual([{ cwd: home, env: { KEEP: "1", CLAUDE_CONFIG_DIR: to }, systemPrompt: "", resume: ID, fork: true }]);
    expect(await filesIn(to)).toEqual(THE_SESSION);
  });

  const silent: SignedIn = { ok: false, problem: "unknown", reason: ACCOUNT_NOT_SAID };
  it.each([
    ["the account it is on is somebody else's now", { ...BOTH, "team-1": as("eve") }, SESSION_NOT_CARRIED],
    ["the account it is on is signed out", { "team-2": as("alice") }, SESSION_NOT_CARRIED],
    ["Claude Code twice fails to identify the original account", { ...BOTH, "team-1": silent }, CLAUDE_ACCOUNT_UNCONFIRMED],
    ["Claude Code twice fails to identify the account it is to go to", { ...BOTH, "team-2": silent }, CLAUDE_ACCOUNT_UNCONFIRMED],
    ["the account it is to go to is somebody else's now", { ...BOTH, "team-2": as("eve") }, CLAUDE_ACCOUNT_CHANGED],
  ])("is neither copied nor opened when %s", async (_when, people, expected) => {
    const { opened, code } = await handedOver(people);
    expect([opened, code]).toEqual([[], expected]);
    expect(await filesIn(to)).toEqual([]);
  });

  it("is said not to be carried only while nothing has run: what the account itself refuses keeps its own name", async () => {
    expect((await handedOver(BOTH, { fails: new ResumeTargetMissingError("No conversation found") })).code).toBe(SESSION_NOT_CARRIED);
    expect((await handedOver(BOTH, { fails: new RuntimeRefusedError("quota", "Limit reached.") })).code).toBe("quota");
    expect((await handedOver(BOTH, { source: TWO })).code).toBe(SESSION_NOT_CARRIED);
    await rm(join(from, "projects"), { recursive: true });
    expect(await handedOver(BOTH)).toMatchObject({ opened: [], code: SESSION_NOT_CARRIED, reason: expect.stringContaining("not in that account's folder") });
  });
});
