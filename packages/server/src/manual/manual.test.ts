import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { API_ERROR_CODES } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createPgliteDatabase, seedWorkspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { loadManual, manualIndex, MERGED_TOPICS, parseManualTopic } from "./manual.ts";

describe("a manual topic's file", () => {
  it("is front matter with a title and a description, then the Markdown", () => {
    const topic = parseManualTopic("hops", "---\ntitle: Hops\ndescription: How far a chain of wakes goes.\n---\n\n# Hops\n\nText.\n");
    expect(topic).toEqual({ id: "hops", title: "Hops", description: "How far a chain of wakes goes.", body: "# Hops\n\nText.\n" });
  });

  it("is refused without front matter, or without either field", () => {
    expect(() => parseManualTopic("a", "# A\n")).toThrow("no front matter");
    expect(() => parseManualTopic("a", "---\ntitle: A\n---\n# A\n")).toThrow("needs a title and a description");
    expect(() => parseManualTopic("a", "---\ntitle: A\nnot a field\n---\n# A\n")).toThrow('"not a field"');
  });
});

describe("loading the manual", () => {
  it("leaves out a topic that does not parse, and says which, instead of failing", () => {
    const directory = mkdtempSync(join(tmpdir(), "pier-manual-"));
    writeFileSync(join(directory, "good.md"), "---\ntitle: Good\ndescription: Fine.\n---\n# Good\n");
    writeFileSync(join(directory, "bad.md"), "# Bad\n");
    writeFileSync(join(directory, "Upper.md"), "---\ntitle: U\ndescription: U.\n---\n# U\n");
    writeFileSync(join(directory, "notes.txt"), "not a topic");
    const problems: string[] = [];
    const topics = loadManual(pathToFileURL(`${directory}/`), (problem) => problems.push(problem));
    expect(topics.map((topic) => topic.id)).toEqual(["good"]);
    expect(problems).toHaveLength(2);
    expect(manualIndex(topics)).toContain("- `good`: Good. Fine.");
  });

  it("finds the repository's topics", () => {
    const problems: string[] = [];
    expect(loadManual(undefined, (problem) => problems.push(problem)).length).toBeGreaterThan(5);
    expect(problems).toEqual([]);
  });
});

describe("the repository's manual", () => {
  const topics = loadManual(undefined, (problem) => {
    throw new Error(problem);
  });

  it.each(topics.map((topic) => [topic.id, topic] as const))("%s is short, titled as its front matter says, and names only real error codes", (_id, topic) => {
    // Short enough to read in one call: past this, split the topic.
    expect(Buffer.byteLength(topic.body)).toBeLessThanOrEqual(8 * 1024);
    expect(topic.body.startsWith(`# ${topic.title}\n`)).toBe(true);
    // An error code is written in backticks, as `UNSEEN_MESSAGES`; environment variables start with PIER_.
    for (const [, code] of topic.body.matchAll(/`([A-Z]+(?:_[A-Z]+)+)`/g)) {
      if (!code!.startsWith("PIER_")) expect(API_ERROR_CODES, `${topic.id} names ${code}`).toContain(code);
    }
    for (const [, id] of topic.body.matchAll(/`pier manual ([a-z-]+)`/g)) {
      expect(topics.map((entry) => entry.id), `${topic.id} sends readers to ${id}`).toContain(id);
    }
  });
});

describe("topics that became part of another one", () => {
  it("are gone themselves, and lead to one that is there", () => {
    const ids = loadManual().map((topic) => topic.id);
    for (const [old, now] of MERGED_TOPICS) {
      expect(ids).not.toContain(old);
      expect(ids).toContain(now);
    }
  });
});

describe("GET /api/manual", () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  beforeAll(async () => {
    database = await createPgliteDatabase();
    app = createApp({ db: database.db, isDraining: () => false });
  });
  afterAll(async () => {
    await database.close();
  });
  const get = async (path: string, token?: string) => {
    const response = await app.request(path, token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } });
    return { status: response.status, type: response.headers.get("content-type"), text: await response.text() };
  };

  it("answers the index and each topic as Markdown, to anyone signed in", async () => {
    const { agent } = await database.db.transaction(seedWorkspace);
    const index = await get("/api/manual", agent.token);
    expect([index.status, index.type]).toEqual([200, "text/markdown; charset=utf-8"]);
    expect(index.text).toMatch(/^# Pier manual\n/);
    expect(index.text).toContain("- `waking`: ");

    const topic = await get("/api/manual/waking", agent.token);
    expect([topic.status, topic.type]).toEqual([200, "text/markdown; charset=utf-8"]);
    expect(topic.text).toMatch(/^# /);
    expect(topic.text).not.toContain("description:");

    expect((await get("/api/manual")).status).toBe(401);
  });

  it("answers a topic that became part of another one with that one", async () => {
    const { agent } = await database.db.transaction(seedWorkspace);
    const topic = await get("/api/manual/hops", agent.token);
    expect(topic).toEqual(await get("/api/manual/waking", agent.token));
  });

  it("says how to find the topics when there is no such one", async () => {
    const { agent } = await database.db.transaction(seedWorkspace);
    const missing = await get("/api/manual/hopping", agent.token);
    expect(missing.status).toBe(404);
    expect(JSON.parse(missing.text)).toEqual({ error: { code: "NOT_FOUND", message: 'The manual has no topic "hopping". `pier manual` lists the topics.' } });
  });
});
