import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EXEC_REPOS_FILE, execSources, whyNotCode } from "./execSources.ts";
import { WEBAPP } from "./testing.ts";

let home: string;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-exec-sources-"));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});
const list = (content: unknown): Promise<void> => writeFile(join(home, EXEC_REPOS_FILE), typeof content === "string" ? content : JSON.stringify(content));

describe("what an owner lets other runtimes see", () => {
  it("is nothing without the file, and what the file lists with it, by the repository's remote in small letters", async () => {
    expect(await execSources(home)).toEqual({});
    await list({ grok: [{ repo: "webapp", key: "Acme/WebApp", channels: ["#webapp"] }] });
    const sources = await execSources(home);
    expect(sources).toEqual({ grok: [{ repo: "webapp", key: WEBAPP, channels: ["#webapp"] }] });
    expect(whyNotCode("grok", WEBAPP, sources)).toBeUndefined();
    // The label is the server's to weigh: another repository under the same label is not let through here.
    expect(whyNotCode("grok", "acme/payroll", sources)).toContain("does not let grok see acme/payroll");
    expect(whyNotCode("kimi", WEBAPP, sources)).toContain("does not let kimi see");
    expect(whyNotCode("claude", "acme/payroll", sources)).toBeUndefined();
    expect(whyNotCode("codex", "acme/payroll", {})).toBeUndefined();
  });

  it("is nothing where the file does not read, which is said once", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    await list("{ grok");
    expect(await execSources(home)).toEqual({});
    await execSources(home);
    expect(said.mock.calls.flat()).toEqual([expect.stringContaining("it is not valid JSON")]);
  });

  it("lets a runtime whose list is wrong see nothing, and keeps the other's", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const webapp = { repo: "webapp", key: WEBAPP, channels: [] };
    await list({ grok: [webapp, { repo: "payroll" }], kimi: [webapp], pi: "everything" });
    expect(await execSources(home)).toEqual({ kimi: [webapp] });
    expect(said.mock.calls.flat().join()).toMatch(/for grok is not a list.*for pi is not a list/);
  });
});
