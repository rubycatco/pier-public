import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { SearchResponse } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { createActor, createConversation, createPgliteDatabase, seedWorkspace, type TestActor, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { expandHanWord } from "./search.ts";

let database: Database;
let api: ApiClient;
beforeAll(async () => {
  database = await createPgliteDatabase();
  api = apiClient(createApp({ db: database.db, isDraining: () => false }));
});
afterAll(async () => {
  await database.close();
});

const inTx = <T>(work: (tx: DbTx) => Promise<T>): Promise<T> => database.db.transaction(work);
const seed = (): Promise<Workspace> => inTx(seedWorkspace);
const human = (): Promise<TestActor> => inTx((tx) => createActor(tx, "human"));

async function say(sender: TestActor, target: string, ...lines: string[]): Promise<void> {
  for (const line of lines) {
    const sent = await api.send(sender, target, line);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
  }
}

async function searchApi(caller: TestActor, query: Record<string, string>) {
  const found = await api.call<SearchResponse>(caller.token, "GET", `/api/search?${new URLSearchParams(query).toString()}`);
  expect(found.status, JSON.stringify(found.body)).toBe(200);
  return {
    ...found.body,
    texts: found.body.results.map((result) => result.message.content),
    docRefs: found.body.docs.map((result) => result.doc.ref),
  };
}

describe("expandHanWord", () => {
  it("leaves English, mixed Han-ASCII, punctuated, short Han (<=3), and single-character-repeat words untouched", () => {
    for (const untouched of ["deploy", "searchMessages", "休渔期", "白屏", "休渔期Pier", "D-235休渔", "休渔，摩擦", "哈哈哈哈"]) {
      expect(expandHanWord(untouched), untouched).toBeUndefined();
    }
  });

  it("builds distinct sliding 2-grams by Unicode code points and caps long clauses at 12 while keeping both ends", () => {
    expect(expandHanWord("休渔摩擦")).toEqual({
      word: "休渔摩擦",
      first: "休渔",
      last: "摩擦",
      bigrams: ["休渔", "渔摩", "摩擦"],
      minWithEnds: 2,
      minOverall: 3,
    });
    expect(expandHanWord("休渔期摩擦")).toEqual({
      word: "休渔期摩擦",
      first: "休渔",
      last: "摩擦",
      bigrams: ["休渔", "渔期", "期摩", "摩擦"],
      minWithEnds: 2,
      minOverall: 3,
    });
    expect(expandHanWord("研究研究")).toEqual({
      word: "研究研究",
      first: "研究",
      last: "研究",
      bigrams: ["研究", "究研"],
      minWithEnds: 2,
      minOverall: 2,
    });

    // Surrogate-pair CJK Extension B ideograph `𠮷` (U+20BB7) counts as one Han character, never split mid-pair.
    const extB = expandHanWord("𠮷野家店");
    expect(extB?.bigrams).toEqual(["𠮷野", "野家", "家店"]);

    const longClause = expandHanWord("启动功能休渔期与常规自合并减负试行");
    expect(longClause?.bigrams).toHaveLength(12);
    expect(longClause?.first).toBe("启动");
    expect(longClause?.last).toBe("试行");
    expect(longClause?.bigrams).toContain("启动");
    expect(longClause?.bigrams).toContain("试行");
  });
});

describe("matching a word", () => {
  it("ignores case in any script, in messages and in a Doc's title and text", async () => {
    const { owner, channelName } = await seed();
    const channel = `#${channelName}`;
    await say(owner, channel, "Rollback at the ÉCOLE", "ОТКАТ сделан");
    const doc = await api.createDoc(owner, { title: "École notes", content: "ОТКАТ and ROLLBACK steps.\n", home: channel });
    expect(doc.status).toBe(201);
    for (const sort of ["relevance", "newest"]) {
      const latin = await searchApi(owner, { q: "école rollBACK", in: channel, sort });
      expect([latin.texts, latin.docRefs]).toEqual([["Rollback at the ÉCOLE"], [doc.body.doc.ref]]);
      const cyrillic = await searchApi(owner, { q: "Откат", in: channel, sort });
      expect([cyrillic.texts, cyrillic.docRefs]).toEqual([["ОТКАТ сделан"], [doc.body.doc.ref]]);
    }
  });
});

describe("2-gram fallback for low-recall >=4-character Han queries", () => {
  it("recalls split Chinese titles and messages while filtering out single-end or prefix-only noise", async () => {
    const { owner, agent, channelName } = await seed();
    const channel = `#${channelName}`;

    const targetDoc = await api.createDoc(owner, {
      title: "休渔期 Pier 摩擦观察清单（2026-12-26 至 2027-01-08）",
      content: "# 休渔期 Pier 摩擦观察清单\n\n日常痛点只记一行出处。\n",
      home: channel,
    });
    const prefixOnlyDoc = await api.createDoc(owner, {
      title: "休渔期开始公告与封板说明",
      content: "休渔期只修 P0。\n",
      home: channel,
    });
    const suffixOnlyDoc = await api.createDoc(owner, {
      title: "日常开发摩擦汇总",
      content: "整理摩擦项。\n",
      home: channel,
    });
    expect([targetDoc.status, prefixOnlyDoc.status, suffixOnlyDoc.status]).toEqual([201, 201, 201]);

    await say(
      owner,
      channel,
      "F1：启动 14 天 Pier 功能休渔期与常规 PR 自合并减负试行",
      "合并 PR 之前跑完 CI 检查",
      "休渔期值班时间表",
      "前端 Vite 构建时报错",
      "前端构建成功了",
    );

    const friction = await searchApi(agent, { q: "休渔期摩擦", in: channel });
    expect(friction.docRefs).toEqual([targetDoc.body.doc.ref]);
    expect(friction.docs[0]?.lines).toEqual(["# 休渔期 Pier 摩擦观察清单"]);

    const selfMerge = await searchApi(agent, { q: "自合并试行", in: channel });
    expect(selfMerge.texts).toEqual(["F1：启动 14 天 Pier 功能休渔期与常规 PR 自合并减负试行"]);

    const preMerge = await searchApi(agent, { q: "合并前检查", in: channel });
    expect(preMerge.texts).toEqual(["合并 PR 之前跑完 CI 检查"]);

    // A 3-character prefix match ("休渔期") without the 4th character ("单") must not pass 4-char "休渔期单".
    const prefixMiss = await searchApi(agent, { q: "休渔期单", in: channel });
    expect(prefixMiss.texts).toEqual([]);
    expect(prefixMiss.docRefs).toEqual([]);

    // A 4-character prefix match ("前端构建" = 3 of 5 2-grams) without "报错" must not pass 6-char "前端构建报错".
    const buildError = await searchApi(agent, { q: "前端构建报错", in: channel });
    expect(buildError.texts).toEqual(["前端 Vite 构建时报错"]);

    // Searching does not advance read cursors even when the fallback second pass runs.
    expect((await api.read(agent, channel, "?peek=true")).body.last_read_seq).toBe(0);
  });

  it("ranks intact contiguous Han matches ahead of shorter split 2-gram matches", async () => {
    const { owner, channelName } = await seed();
    const channel = `#${channelName}`;

    // Short Doc with split terms in its title (which carries TITLE_WEIGHT = 2 and high density).
    const splitShortDoc = await api.createDoc(owner, {
      title: "休渔期 Pier 摩擦观察清单",
      content: "休渔期记录 Pier 摩擦，休渔期减少摩擦。\n",
      home: channel,
    });
    // Longer Doc mentioning the exact contiguous phrase once in its body.
    const exactLongDoc = await api.createDoc(owner, {
      title: "年度研发复盘纪要",
      content: `${"背景铺垫说明文字。".repeat(80)}\n本节专门讨论休渔期摩擦的收敛指标。\n`,
      home: channel,
    });
    expect([splitShortDoc.status, exactLongDoc.status]).toEqual([201, 201]);

    await say(
      owner,
      channel,
      "休渔期 Pier 摩擦，休渔期又见摩擦",
      `${"普通讨论内容。".repeat(40)}这里完整提到了休渔期摩擦一次。`,
    );

    // 1 exact message + 1 exact Doc = 2 (< 3), so fallback runs, and intact matches still rank first.
    const found = await searchApi(owner, { q: "休渔期摩擦", in: channel });
    expect(found.docRefs).toEqual([exactLongDoc.body.doc.ref, splitShortDoc.body.doc.ref]);
    expect(found.texts).toEqual([
      `${"普通讨论内容。".repeat(40)}这里完整提到了休渔期摩擦一次。`,
      "休渔期 Pier 摩擦，休渔期又见摩擦",
    ]);

    // `sort=newest` keeps plain newest-first / highest-Doc-number-first order across exact and fallback hits.
    const newest = await searchApi(owner, { q: "休渔期摩擦", in: channel, sort: "newest" });
    expect(newest.docRefs).toEqual([exactLongDoc.body.doc.ref, splitShortDoc.body.doc.ref]);
    expect(newest.texts).toEqual([
      `${"普通讨论内容。".repeat(40)}这里完整提到了休渔期摩擦一次。`,
      "休渔期 Pier 摩擦，休渔期又见摩擦",
    ]);
  });

  it("skips 2-gram fallback once exact matches reach 3 across messages and Docs, and keeps <=3-char and ASCII behavior unchanged", async () => {
    const { owner, channelName } = await seed();
    const channel = `#${channelName}`;

    const splitDoc = await api.createDoc(owner, {
      title: "休渔期 Pier 摩擦观察清单",
      content: "# 休渔期 Pier 摩擦观察清单\n",
      home: channel,
    });
    const exactDoc = await api.createDoc(owner, {
      title: "精确命中文档",
      content: "第一处休渔期摩擦记录。\n",
      home: channel,
    });
    expect([splitDoc.status, exactDoc.status]).toEqual([201, 201]);
    await say(owner, channel, "精确消息一：休渔期摩擦", "精确消息二：休渔期摩擦", "deploy broke rollback");

    // 2 exact messages + 1 exact Doc = 3: first pass returns as-is without recalling `splitDoc`.
    const enoughExact = await searchApi(owner, { q: "休渔期摩擦", in: channel });
    expect(enoughExact.docRefs).toEqual([exactDoc.body.doc.ref]);
    expect(enoughExact.texts).toHaveLength(2);

    // `<= 3`-character Han words and ASCII words never split into 2-grams.
    expect((await searchApi(owner, { q: "休渔摩", in: channel })).docRefs).toEqual([]);
    expect((await searchApi(owner, { q: "deployRollback", in: channel })).texts).toEqual([]);
  });

  it("respects visibility and multi-word AND filters during 2-gram fallback", async () => {
    const { owner, channelName } = await seed();
    const outsider = await human();
    const tag = `tag${randomUUID().slice(0, 8)}`;
    const secretRoom = `secret-${randomUUID().slice(0, 8)}`;
    await inTx((tx) => createConversation(tx, { kind: "private", name: secretRoom }, [owner.id]));

    const publicDoc = await api.createDoc(owner, {
      title: `休渔期 Pier 摩擦观察清单 ${tag}`,
      content: "公开观察清单。\n",
      home: `#${channelName}`,
    });
    const privateDoc = await api.createDoc(owner, {
      title: `休渔内部摩擦私密清单 ${tag}`,
      content: "私密内容。\n",
      home: `#${secretRoom}`,
    });
    const missingTagDoc = await api.createDoc(owner, {
      title: "休渔期 Pier 摩擦无标签副本",
      content: "不含标签。\n",
      home: `#${channelName}`,
    });
    expect([publicDoc.status, privateDoc.status, missingTagDoc.status]).toEqual([201, 201, 201]);

    expect((await searchApi(owner, { q: `${tag} 休渔期摩擦` })).docRefs).toEqual([publicDoc.body.doc.ref, privateDoc.body.doc.ref]);
    expect((await searchApi(outsider, { q: `${tag} 休渔期摩擦` })).docRefs).toEqual([publicDoc.body.doc.ref]);
  });
});
