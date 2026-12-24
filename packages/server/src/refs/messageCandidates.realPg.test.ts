import { and, desc, eq, or, sql, type SQL } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Database } from "../db/client.ts";
import { docs, docVersions, messages } from "../db/schema.ts";
import { createRealPgDatabase, seedWorkspace, type RealPgDatabase, type Workspace } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { apiClient, type ApiClient } from "../http/testing.ts";
import { containsAny, messageContainsAny, sourcesOf, unspelled } from "./refs.ts";

/**
 * Freeze the pre-index SQL independently so a change to the normalization or index cannot change the oracle. It
 * admits `T-20` and `T-2:7` for `T-2`, which `linesReferring` then left out after the limit (T-412); `holds` is that
 * check, written again here.
 */
function originalContainsAny(forms: readonly string[]): SQL {
  const column = sql`${messages.content}`;
  const plain = sql`regexp_replace(regexp_replace(regexp_replace(regexp_replace(
    regexp_replace(${column}, ${"\\\\([!-/:-@[-`{-~])"}, '\\1', 'g'),
    '&#0*45;|&#[xX]0*2[dD];|&hyphen;|&dash;', '-', 'g'),
    '&#0*58;|&#[xX]0*3[aA];|&colon;', ':', 'g'),
    '&#0*35;|&#[xX]0*23;|&num;', '#', 'g'),
    '&#0*43;|&#[xX]0*2[bB];|&plus;', '+', 'g')`;
  const contains = (text: SQL) => or(...forms.map((form) => sql`strpos(${text}, ${form}) > 0`));
  return or(contains(column), and(or(sql`strpos(${column}, ${"\\"}) > 0`, sql`strpos(${column}, '&') > 0`), contains(plain))) as SQL;
}

/** True when `content` holds one of `forms` not followed by a digit or by `:` and a digit, as the page reads it. */
function holds(content: string, forms: readonly string[]): boolean {
  const plain = unspelled(content);
  return forms.some((form) => {
    for (let at = plain.indexOf(form); at !== -1; at = plain.indexOf(form, at + 1)) {
      if (!/^(?:\d|:\d)/.test(plain.slice(at + form.length))) return true;
    }
    return false;
  });
}

describe("indexed back-reference candidates against the original substring query", () => {
  let server: RealPgDatabase;
  let database: Database;
  let fixture: Workspace;
  let api: ApiClient;
  let channelId: string;
  let senderId: string;
  beforeAll(async () => {
    server = await createRealPgDatabase();
    database = server.connect();
    fixture = await database.db.transaction(seedWorkspace);
    api = apiClient(createApp({ db: database.db, isDraining: () => false }));
    channelId = fixture.channelId;
    senderId = fixture.ownerId;
  });
  afterAll(async () => { await server.drop(); });

  const candidates = (predicate: SQL) => database.db.select({ seq: messages.convSeq }).from(messages)
    .where(and(eq(messages.kind, "chat"), predicate)).orderBy(desc(messages.convSeq)).limit(2_000);

  /** What the original query admits that `holds` keeps, the first 2,000 of them: the candidates as they should be. */
  const expectedCandidates = async (forms: readonly string[]) => {
    const all = await database.db.select({ seq: messages.convSeq, content: messages.content }).from(messages)
      .where(and(eq(messages.kind, "chat"), originalContainsAny(forms))).orderBy(desc(messages.convSeq));
    return { admitted: all.length, kept: all.filter((row) => holds(row.content, forms)).slice(0, 2_000).map(({ seq }) => ({ seq })) };
  };

  it("keeps every text that holds the reference, and no longer number, for each spelling, alias and reference kind", async () => {
    const forms = [
      "T-2", "T-2:7", "D-2", "D-2:7", "#dev:1", "#dev:1:3", "#old_name-2:1",
      "#123:9", "#dm:1", "dm:1+b:2", "dm:a+b:2", "dm:a+b:2:3",
      "dm:a+dm:1", "dm:1+z:2", "#" + "a".repeat(32) + ":999999999999999",
    ];
    const spellings = [
      ["-", ":", "#", "+"], ["\\-", "\\:", "\\#", "\\+"], ["&#045;", "&#058;", "&#035;", "&#043;"],
      ["&#X002D;", "&#x003a;", "&#X023;", "&#x02B;"], ["&hyphen;", "&colon;", "&num;", "&plus;"],
      ["&dash;", "\\&#58;", "\\&num;", "\\&#x2b;"],
    ];
    const texts = ["No reference.", "#dm:1+b:2", "dm:a+dm:1+z:2", "#dev:1T-2D-2", "####dev:1", "T-200000000000000000000"];
    for (const form of forms) {
      for (const spelling of spellings) {
        const rendered = form.replace(/[-:#+]/g, (ch) => spelling["-:#+".indexOf(ch)]!);
        texts.push(rendered, "url/" + rendered + "00", "`" + rendered + "`", rendered + ":3", "> " + rendered);
      }
    }
    await database.db.insert(messages).values(texts.map((content, index) => ({
      conversationId: channelId, senderId, convSeq: index + 1, kind: "chat" as const, content,
    })));
    for (const alternatives of [...forms.map((form) => [form]), ["#dev:1", "#old_name-2:1"]]) {
      const { admitted, kept } = await expectedCandidates(alternatives);
      expect(kept.length, alternatives.join(", ")).toBeGreaterThan(0);
      expect(kept.length, alternatives.join(", ")).toBeLessThan(admitted);
      expect(await candidates(messageContainsAny(new Set(alternatives))), alternatives.join(", ")).toEqual(kept);
      // The same check without the index, as Docs are found.
      expect(await candidates(containsAny(sql`${messages.content}`, new Set(alternatives))), alternatives.join(", ")).toEqual(kept);
    }
  });

  it("rechecks the full DM and the whole number before the 2,000-candidate limit, so newer look-alikes crowd out nothing", async () => {
    await database.db.execute(sql`INSERT INTO messages (conversation_id, sender_id, conv_seq, kind, content)
      SELECT ${channelId}::uuid, ${senderId}::uuid, n + 10000, 'chat',
        CASE WHEN n > 4004 THEN 'T-' || (10 + n % 10) || ' and T-1:' || n WHEN n > 2002 THEN 'dm:other+z:42' WHEN n > 2 THEN 'dm:a+z:420' ELSE 'dm:a+z:42 for T-1' END
      FROM generate_series(1, 6006) AS n`);
    for (const forms of [["dm:a+z:42"], ["T-1"]]) {
      // The original query fills its 2,000 with look-alikes newer than the two that refer.
      expect(await candidates(originalContainsAny(forms))).not.toContainEqual({ seq: 10001 });
      const { kept } = await expectedCandidates(forms);
      expect(kept).toEqual([{ seq: 10002 }, { seq: 10001 }]);
      expect(await candidates(messageContainsAny(new Set(forms))), forms[0]).toEqual(kept);
      expect(await candidates(containsAny(sql`${messages.content}`, new Set(forms))), forms[0]).toEqual(kept);
    }

    // A selective lookup should use the expression index with PostgreSQL's ordinary planner settings.
    await database.db.execute(sql`VACUUM ANALYZE messages`);
    const selective = candidates(messageContainsAny(new Set(["T-919"])));
    const plan = await database.db.execute(sql`EXPLAIN ${selective}`) as { rows: { "QUERY PLAN": string }[] };
    expect(plan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain("Bitmap Index Scan on idx_messages_chat_ref_keys");
  });

  it("uses idx_doc_versions_ref_keys for Docs while ignoring old-only versions and unchanged lines across since (T-1741)", async () => {
    const ownerActor = { id: fixture.owner.id, handle: fixture.owner.handle, kind: "human" as const, role: "owner" as const };
    const targetTask = (await api.createTask(fixture.owner, { title: "Doc ref target" })).body.task.ref;
    const taskNum = targetTask.slice(2);

    // 1. Old-version-only reference: v1 cites the Task, v2 removes it -> current version must NOT match.
    const removedDoc = (await api.createDoc(fixture.owner, { title: "Removed ref", content: `# Old\n\nMentions ${targetTask}.\n` })).body.doc;
    expect((await api.editDoc(fixture.owner, removedDoc.ref, { edits: [{ old_text: `Mentions ${targetTask}.`, new_text: "No longer mentioned." }] })).status).toBe(200);

    // 2. Escapes and character entities in current Doc version still match through the GIN index + regex recheck.
    const escapedDoc = (await api.createDoc(fixture.owner, {
      title: "Escaped refs",
      content: `# Escaped\n\nSlash T\\-${taskNum}\nEntity T&#45;${taskNum}\nLook-alike ${targetTask}0 and ${targetTask}:5\n`,
    })).body.doc;

    // 3. `since` with the exact same referring line before and after `since`: editing another line does not make it new.
    const sinceDoc = (await api.createDoc(fixture.owner, {
      title: "Since check",
      content: `# Spec\n\nKeep ${targetTask} unchanged.\n\nFooter v1.\n`,
    })).body.doc;
    const sinceRow = (await database.db.execute(sql`SELECT (now() + interval '5 milliseconds')::text AS ts`)) as { rows: { ts: string }[] };
    const sinceTs = sinceRow.rows[0]!.ts;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect((await api.editDoc(fixture.owner, sinceDoc.ref, { edits: [{ old_text: "Footer v1.", new_text: "Footer v2." }] })).status).toBe(200);

    const allFound = await sourcesOf(database.db, ownerActor, new Set([targetTask]), undefined);
    expect(allFound.filter((s) => s.kind === "doc").map((s) => [s.ref, s.excerpt])).toEqual([
      [sinceDoc.ref, `Keep ${targetTask} unchanged.`],
      [escapedDoc.ref, `Slash T\\-${taskNum}`],
      [escapedDoc.ref, `Entity T&#45;${taskNum}`],
    ]);
    // Same line before and after `since` returns nothing new.
    expect(await sourcesOf(database.db, ownerActor, new Set([targetTask]), undefined, sinceTs)).toEqual([]);

    // Adding a genuinely new referring line after `since` returns only that new line.
    expect((await api.editDoc(fixture.owner, sinceDoc.ref, { edits: [{ old_text: "Footer v2.", new_text: `Added ${targetTask} now.` }] })).status).toBe(200);
    const newFound = await sourcesOf(database.db, ownerActor, new Set([targetTask]), undefined, sinceTs);
    expect(newFound.map((s) => [s.ref, s.excerpt])).toEqual([[sinceDoc.ref, `Added ${targetTask} now.`]]);

    // Bulk noise Docs so PostgreSQL selects idx_doc_versions_ref_keys under default planner settings.
    await database.db.execute(sql`
      WITH made AS (
        INSERT INTO conversations (kind, parent_conversation_id)
        SELECT 'doc', ${channelId}::uuid FROM generate_series(1, 1500) RETURNING id
      ), numbered AS (
        INSERT INTO docs (conversation_id, title, created_by)
        SELECT id, 'Noise', ${senderId}::uuid FROM made RETURNING id, doc_number
      )
      INSERT INTO doc_versions (doc_id, version, author_id, content, block_blame, event_seq)
      SELECT id, 1, ${senderId}::uuid, 'Unrelated doc body referencing T-' || (10000 + doc_number)::text, '[]'::jsonb, 1
      FROM numbered`);
    await database.db.execute(sql`VACUUM ANALYZE docs, doc_versions`);

    const docPlan = await database.db.execute(sql`
      EXPLAIN SELECT ${docs.id} FROM ${docs}
      WHERE EXISTS (
        SELECT 1 FROM ${docVersions}
        WHERE ${docVersions.docId} = ${docs.id}
          AND ${docVersions.version} = ${docs.currentVersion}
          AND pier_ref_keys(${docVersions.content}) @@ quote_literal(${"T-919"}::text)::tsquery
          AND pier_ref_plain(${docVersions.content}) ~ '(?:T-919)(?![0-9]|:[0-9])'
      )`) as { rows: { "QUERY PLAN": string }[] };
    expect(docPlan.rows.map((row) => row["QUERY PLAN"]).join("\n")).toContain("Bitmap Index Scan on idx_doc_versions_ref_keys");
  });
});
