/**
 * The attachment tests, run against each place their bytes can be kept:
 * attachments.test.ts on disk, bucket.realS3.test.ts in a local S3 server.
 */

import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { and, eq } from "drizzle-orm";

import { MAX_ATTACHMENT_BYTES, attachmentIdOf, type ApiErrorResponse, type AttachmentResponse, type SendMessageResponse } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { createActor, createConversation, createPgliteDatabase, seedWorkspace, setRunStatus, startRun, type Workspace } from "../db/testing.ts";
import { conversations } from "../db/schema.ts";
import { createApp } from "../http/app.ts";
import type { FileStore } from "./store.ts";

export interface Backend {
  readonly store: FileStore;
  /** The keys of every file kept, sorted. */
  keys(): Promise<string[]>;
  close(): Promise<void>;
}

export function describeAttachments(where: string, open: () => Promise<Backend>): void {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  let backend: Backend;
  beforeAll(async () => {
    database = await createPgliteDatabase();
    backend = await open();
    app = createApp({ db: database.db, isDraining: () => false, attachmentStore: backend.store });
  });
  afterAll(async () => {
    await database.close();
    // Undefined when opening it failed: that failure is the one to see.
    await (backend as Backend | undefined)?.close();
  });

  const seed = (): Promise<Workspace> => database.db.transaction((tx: DbTx) => seedWorkspace(tx));
  const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

  interface Caller {
    readonly token: string;
    readonly runId?: string;
  }
  const headersOf = (caller: Caller, more: Record<string, string> = {}): Record<string, string> => ({
    authorization: `Bearer ${caller.token}`,
    ...(caller.runId === undefined ? {} : { "x-pier-run-id": caller.runId }),
    ...more,
  });

  async function upload(caller: Caller, query: string, bytes: Uint8Array, type = "image/png") {
    const response = await app.request(`/api/attachments${query}`, { method: "POST", headers: headersOf(caller, { "content-type": type }), body: bytes });
    const body = (await response.json()) as AttachmentResponse & Partial<ApiErrorResponse>;
    return { status: response.status, body, code: body.error?.code };
  }

  const download = (caller: Caller, path: string) => app.request(path, { headers: headersOf(caller) });
  async function send(caller: Caller, target: string, content: string): Promise<SendMessageResponse> {
    const response = await app.request(`/api/conversations/${encodeURIComponent(target)}/messages`, {
      method: "POST",
      headers: headersOf(caller, { "content-type": "application/json" }),
      body: JSON.stringify({ content }),
    });
    const body = (await response.json()) as SendMessageResponse;
    expect(response.status, JSON.stringify(body)).toBe(201);
    return body;
  }
  /** The threads under the message, made or not: none until its first reply. */
  const threadsUnder = (messageId: string) =>
    database.db
      .select({ id: conversations.id })
      .from(conversations)
      .where(and(eq(conversations.kind, "thread"), eq(conversations.parentMessageId, messageId)));
  /** What is kept, and what waits to be: nothing an upload leaves behind is missed. */
  const filesKept = async (): Promise<string[]> => {
    const waiting = await readdir(backend.store.incoming).catch(() => []);
    return [...(await backend.keys()), ...waiting.map((name) => `incoming/${name}`)].toSorted();
  };

  describe(`attachments kept ${where}`, () => {
    it("are kept under the conversation they were uploaded to, and come back as the same bytes, always as a download", async () => {
      const { owner, agent, channelName } = await seed();

      const made = await upload(owner, `?to=%23${channelName}&name=${encodeURIComponent("../shots/Screen shot (1) ü.png")}`, PNG);

      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const { attachment } = made.body;
      expect([attachment.filename, attachment.mime, attachment.size_bytes]).toEqual(["Screen shot (1) ü.png", "image/png", PNG.length]);
      expect(attachment.path).toBe(`/api/attachments/${attachment.id}/Screen%20shot%20(1)%20%C3%BC.png`);
      expect(attachment.markdown).toBe(`![Screen shot (1) ü.png](/api/attachments/${attachment.id}/Screen%20shot%20%281%29%20%C3%BC.png)`);
      expect(attachmentIdOf(`http://127.0.0.1:3000${attachment.path}`)).toBe(attachment.id);

      const got = await download(agent, attachment.path);
      expect(got.status).toBe(200);
      expect(Buffer.from(await got.arrayBuffer())).toEqual(PNG);
      expect(Object.fromEntries(["content-type", "content-disposition", "x-content-type-options"].map((name) => [name, got.headers.get(name)]))).toEqual({
        "content-type": "image/png",
        "content-disposition": `attachment; filename="Screen shot (1) _.png"; filename*=UTF-8''Screen%20shot%20(1)%20%C3%BC.png`,
        "x-content-type-options": "nosniff",
      });
      // The name in the path is for people; the id alone finds it too.
      expect((await download(agent, `/api/attachments/${attachment.id}`)).status).toBe(200);
    });

    it("return 404 and log the attachment id and path when the stored file is missing", async () => {
      const { owner, channelName } = await seed();
      const bytes = Buffer.from("This file is missing from the restored volume.");
      const made = await upload(owner, `?to=%23${channelName}&name=missing.txt`, bytes, "text/plain");
      expect(made.status).toBe(201);
      const { attachment } = made.body;
      const key = createHash("sha256").update(bytes).digest("hex");
      await backend.store.remove(key);

      using log = vi.spyOn(console, "error").mockImplementation(() => {});
      const got = await download(owner, attachment.path);
      expect(got.status).toBe(404);
      expect(await got.json()).toEqual({ error: { code: "ATTACHMENT_NOT_FOUND", message: `No attachment ${attachment.id}` } });
      expect(log).toHaveBeenCalledExactlyOnceWith(`Attachment ${attachment.id} has no file under ${key}.`);
    });

    it("keep the same bytes once on disk, and take an HTML page as a file of that type that is never shown as a page", async () => {
      const { owner, channelName } = await seed();
      const page = Buffer.from("<script>alert(1)</script>");
      const before = (await filesKept()).length;

      const first = await upload(owner, `?to=%23${channelName}&name=a.html`, page, "text/html; charset=utf-8");
      const second = await upload(owner, `?to=%23${channelName}&name=b.html`, page, "not a type");

      expect([first.status, second.status]).toEqual([201, 201]);
      expect(first.body.attachment.id).not.toBe(second.body.attachment.id);
      expect((await filesKept()).length).toBe(before + 1);
      expect([first.body.attachment.mime, second.body.attachment.mime]).toEqual(["text/html", "application/octet-stream"]);
      expect(first.body.attachment.markdown).toBe(`[a.html](/api/attachments/${first.body.attachment.id}/a.html)`);
      const got = await download(owner, first.body.attachment.path);
      expect(got.headers.get("content-disposition")).toMatch(/^attachment;/);
      expect(got.headers.get("content-security-policy")).toContain("sandbox");
    });

    it("are seen only by whoever sees their conversation", async () => {
      const { owner, agent } = await seed();
      const { outsider, room } = await database.db.transaction(async (tx: DbTx) => ({
        outsider: await createActor(tx, "human"),
        room: await createConversation(tx, { kind: "private" }, [owner.id]),
      }));

      const made = await upload(owner, `?to=%23${room.name}&name=plan.pdf`, Buffer.from("%PDF-1.7"), "application/pdf");
      expect(made.status).toBe(201);

      const before = await filesKept();
      for (const stranger of [outsider, agent]) {
        const got = await download(stranger, made.body.attachment.path);
        expect([got.status, ((await got.json()) as ApiErrorResponse).error.code]).toEqual([404, "ATTACHMENT_NOT_FOUND"]);
        // Bytes no one stored before: refused, and none of them kept.
        expect((await upload(stranger, `?to=%23${room.name}`, Buffer.from(`only ${stranger.id}`))).code).toBe("CONVERSATION_NOT_FOUND");
        expect((await upload(stranger, "?to=%23no-such-channel", Buffer.from(`nowhere ${stranger.id}`))).code).toBe("CONVERSATION_NOT_FOUND");
      }
      expect(await filesKept()).toEqual(before);
      expect((await download(owner, "/api/attachments/not-an-id")).status).toBe(404);
    });

    it("go under a message that has no reply yet, making no thread until the reply that links them (T-331)", async () => {
      const { owner, agent, channelName } = await seed();
      const { message: root } = await send(owner, `#${channelName}`, "What does the log say?");
      const thread = `#${channelName}:${root.conv_seq}`;

      const made = await upload(agent, `?to=${encodeURIComponent(thread)}&name=log.txt`, Buffer.from("all quiet"), "text/plain");

      expect(made.status, JSON.stringify(made.body)).toBe(201);
      // Nothing new for anyone to see or follow until someone replies.
      expect(await threadsUnder(root.id)).toEqual([]);
      const { message: reply } = await send(owner, thread, `Here: ${made.body.attachment.markdown}`);
      expect((await threadsUnder(root.id)).map((row) => row.id)).toEqual([reply.conversation_id]);
      const got = await download(owner, made.body.attachment.path);
      expect([got.status, await got.text()]).toEqual([200, "all quiet"]);

      // The same under a direct message, and once the thread exists the file is kept under it.
      const { message: direct } = await send(owner, `@${agent.handle}`, "Your notes?");
      const underDirect = await upload(agent, `?to=${encodeURIComponent(`@${owner.handle}:${direct.conv_seq}`)}&name=notes.txt`, Buffer.from("notes"), "text/plain");
      expect(underDirect.status, JSON.stringify(underDirect.body)).toBe(201);
      expect(underDirect.body.attachment.conversation_id).toBe(direct.conversation_id);
      const inThread = await upload(agent, `?to=${encodeURIComponent(thread)}&name=more.txt`, Buffer.from("more"), "text/plain");
      expect(inThread.body.attachment.conversation_id).toBe(reply.conversation_id);
    });

    it("refuse a thread that has no reply yet where its message could not be replied to, keeping nothing", async () => {
      const { owner, agent, channelName } = await seed();
      const { outsider, room } = await database.db.transaction(async (tx: DbTx) => ({
        outsider: await createActor(tx, "human"),
        room: await createConversation(tx, { kind: "private" }, [owner.id]),
      }));
      const { message: secret } = await send(owner, `#${room.name}`, "Only for me.");
      const { message: doomed } = await send(owner, `#${channelName}`, "Archived soon.");
      const before = await filesKept();

      for (const stranger of [outsider, agent]) {
        const refused = await upload(stranger, `?to=${encodeURIComponent(`#${room.name}:${secret.conv_seq}`)}`, Buffer.from(`unseen ${stranger.id}`));
        expect(refused.code).toBe("CONVERSATION_NOT_FOUND");
      }
      expect((await upload(owner, `?to=${encodeURIComponent(`#${channelName}:999`)}`, Buffer.from("no such message"))).code).toBe("INVALID_REQUEST");
      const archived = await app.request(`/api/channels/${doomed.conversation_id}/archive`, { method: "POST", headers: headersOf(owner) });
      expect(archived.status).toBe(200);
      expect((await upload(owner, `?to=${doomed.conversation_id}:${doomed.conv_seq}`, Buffer.from("too late"))).code).toBe("CONVERSATION_ARCHIVED");
      expect(await filesKept()).toEqual(before);
      expect(await threadsUnder(secret.id)).toEqual([]);
      expect(await threadsUnder(doomed.id)).toEqual([]);
    });

    it("refuse a file larger than the limit as it arrives, keeping none of it, and an upload that names no conversation", async () => {
      const { owner, channelName } = await seed();
      const before = await filesKept();

      const tooLarge = await upload(owner, `?to=%23${channelName}&name=big.bin`, Buffer.alloc(MAX_ATTACHMENT_BYTES + 1), "application/octet-stream");

      expect([tooLarge.status, tooLarge.code]).toEqual([413, "ATTACHMENT_TOO_LARGE"]);
      expect(await filesKept()).toEqual(before);
      expect((await upload(owner, "?name=x.png", PNG)).code).toBe("INVALID_REQUEST");
    });

    it("from a Run, are refused once the Run is no longer live", async () => {
      const workspace = await seed();
      const run = await database.db.transaction((tx: DbTx) => startRun(tx, workspace));
      const to = `?to=%23${workspace.channelName}&name=log.txt`;

      expect((await upload(run.asRun, to, Buffer.from("ok"), "text/plain")).status).toBe(201);
      await setRunStatus(database.db, run.id, "fenced");
      expect((await upload(run.asRun, to, Buffer.from("ok"), "text/plain")).code).toBe("LEASE_FENCED");
    });

    it("keep a file someone just attached when an upload of the same bytes is refused at the same moment", async () => {
      const workspace = await seed();
      const to = `?to=%23${workspace.channelName}&name=same.txt`;
      for (let round = 0; round < 10; round += 1) {
        const run = await database.db.transaction((tx: DbTx) => startRun(tx, workspace));
        const bytes = Buffer.from(`same bytes ${run.id}`);
        // Both bodies are held open until the Run has ended, so both arrive together after its upload was let in.
        const { promise: held, resolve: release } = Promise.withResolvers<void>();
        const heldBody = () =>
          new ReadableStream<Uint8Array>({
            async start(controller) {
              await held;
              controller.enqueue(bytes);
              controller.close();
            },
          });
        const post = (caller: Caller) =>
          app.request(`/api/attachments${to}`, { method: "POST", headers: headersOf(caller, { "content-type": "text/plain" }), body: heldBody(), duplex: "half" } as RequestInit);
        const refused = post(run.asRun);
        const kept = post(workspace.owner);
        await new Promise((resolve) => setTimeout(resolve, 20));
        await setRunStatus(database.db, run.id, "fenced");
        release();

        const [refusedResponse, keptResponse] = await Promise.all([refused, kept]);
        expect(refusedResponse.status).toBe(409);
        const { attachment } = (await keptResponse.json()) as AttachmentResponse;
        const got = await download(workspace.owner, attachment.path);
        expect(got.status, `round ${round}`).toBe(200);
        expect(Buffer.from(await got.arrayBuffer())).toEqual(bytes);
      }
    });
  });
}
