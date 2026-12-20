import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { SearchResponse } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase, type TestActor } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";

let server: RealPgDatabase | undefined;
let database: Database;
let api: ApiClient;
beforeAll(async () => {
  server = await createRealPgDatabase();
  database = server.connect({ maxConnections: 4 });
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await server?.drop();
});

async function searchApi(caller: TestActor, query: Record<string, string>) {
  const found = await api.call<SearchResponse>(caller.token, "GET", `/api/search?${new URLSearchParams(query).toString()}`);
  expect(found.status, JSON.stringify(found.body)).toBe(200);
  return {
    ...found.body,
    texts: found.body.results.map((result) => result.message.content),
    docRefs: found.body.docs.map((result) => result.doc.ref),
  };
}

describe("searching on real PostgreSQL", () => {
  it("recalls split Chinese compound titles and messages via 2-gram fallback, ranks intact matches first, and stops once exact hits reach 3", async () => {
    const { owner, agent, channelName } = await database.db.transaction(seedWorkspace);
    const channel = `#${channelName}`;

    const splitDoc = await api.createDoc(owner, {
      title: "休渔期 Pier 摩擦观察清单（2026-12-26 至 2027-01-08）",
      content: "# 休渔期 Pier 摩擦观察清单\n\n日常摩擦记一行出处。\n",
      home: channel,
    });
    const noiseDoc = await api.createDoc(owner, {
      title: "休渔期封板日程",
      content: "休渔期不发唤醒变更。\n",
      home: channel,
    });
    expect([splitDoc.status, noiseDoc.status]).toEqual([201, 201]);

    const trialMsg = await api.send(owner, channel, "F1：启动 14 天 Pier 功能休渔期与常规 PR 自合并减负试行");
    expect(trialMsg.status).toBe(201);

    // Zero exact hits on first pass: fallback recalls `splitDoc` / `trialMsg` and rejects prefix-only `noiseDoc`.
    const fallbackOnly = await searchApi(agent, { q: "休渔期摩擦", in: channel });
    expect(fallbackOnly.docRefs).toEqual([splitDoc.body.doc.ref]);
    expect(fallbackOnly.docs[0]?.lines).toEqual(["# 休渔期 Pier 摩擦观察清单", "日常摩擦记一行出处。"]);
    expect((await searchApi(agent, { q: "自合并试行", in: channel })).texts).toEqual([
      "F1：启动 14 天 Pier 功能休渔期与常规 PR 自合并减负试行",
    ]);

    // Add one longer intact match (total exact hits = 1 < 3): intact match ranks strictly before `splitDoc`.
    const exactDoc = await api.createDoc(owner, {
      title: "节前检查纪要",
      content: `${"背景说明文字。".repeat(60)}\n追踪休渔期摩擦收敛情况。\n`,
      home: channel,
    });
    expect(exactDoc.status).toBe(201);

    const ranked = await searchApi(agent, { q: "休渔期摩擦", in: channel });
    expect(ranked.docRefs).toEqual([exactDoc.body.doc.ref, splitDoc.body.doc.ref]);

    const newest = await searchApi(agent, { q: "休渔期摩擦", in: channel, sort: "newest" });
    expect(newest.docRefs).toEqual([exactDoc.body.doc.ref, splitDoc.body.doc.ref]);

    // Short Chinese words (`<= 3` chars) and ASCII queries stay exact-substring only.
    expect((await searchApi(agent, { q: "休渔摩", in: channel })).docRefs).toEqual([]);

    // Once exact hits reach 3 across messages and Docs, first pass returns directly without 2-gram fallback.
    await api.send(owner, channel, "精确讨论一：休渔期摩擦");
    await api.send(owner, channel, "精确讨论二：休渔期摩擦");
    const enoughExact = await searchApi(agent, { q: "休渔期摩擦", in: channel });
    expect(enoughExact.docRefs).toEqual([exactDoc.body.doc.ref]);
    expect(enoughExact.texts).toHaveLength(2);
  });
});
