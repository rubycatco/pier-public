/**
 * Attachments (docs/DESIGN.md §3): files uploaded to a conversation
 * and linked from Markdown.
 *
 * The bytes are kept first, under their SHA-256, so the same file uploaded
 * twice is kept once; then a row records who uploaded it where, under what
 * name and type. A file whose row was never written is only wasted space.
 * Where the bytes are kept, on disk or in a private bucket, is store.ts's
 * business: downloads always come through here, after the permission check.
 * Downloads always come as a download, never as a page (DESIGN §4.3): what
 * someone uploads cannot run as this site. A picture can also be asked for
 * as a smaller copy to show in place (`?preview=1`, preview.ts).
 *
 * An attachment belongs to the conversation it was uploaded to and is visible to whoever sees that
 * conversation. One uploaded to a thread that has no reply yet, and so does not exist until its first
 * reply, belongs to the conversation the thread is under, which the same people see.
 */

import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, open, rm } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import { and, eq, inArray, isNotNull, or, type SQL } from "drizzle-orm";
import type { Hono } from "hono";

import {
  attachmentPath,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENT_NAME_LENGTH,
  type AttachmentDto,
  type AttachmentResponse,
} from "@pier/shared/protocol";

import { isOwnerWebSession } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import {
  assertNotArchived,
  ensureDirectConversation,
  findConversation,
  isRootOfConversation,
  observable,
  parseTarget,
  refuseDirectThread,
  root,
  threadRootMessage,
  visibleTo,
} from "../conversations/access.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { attachments, conversations, messages } from "../db/schema.ts";
import { isThreadDeletedMark, threadDeletedText } from "../conversations/threadDeletedMark.ts";
import { AttachmentNotFoundError, AttachmentTooLargeError, ConversationArchivedError, ConversationNotFoundError, InvalidRequestError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { holdRunLive } from "../runs/liveRun.ts";
import { pictureSize, previewFilename, previewKeyOf, previewMaker, wantsPreview, type PictureSize } from "./preview.ts";
import type { FileStore } from "./store.ts";

type Row = typeof attachments.$inferSelect;

/** A file's bytes as kept. */
interface Stored {
  readonly key: string;
  readonly size: number;
}

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "image/svg+xml"]);

/** The type sent with an upload, when it looks like one; otherwise bytes of no known type. */
export function mimeOf(contentType: string | undefined): string {
  const type = (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/.test(type) ? type : "application/octet-stream";
}

/** A name to keep: no directories, no control characters, not empty, not too long. */
export function cleanFilename(name: string | undefined): string {
  const base = (name ?? "").split(/[/\\]/).at(-1) ?? "";
  // oxlint-disable-next-line no-control-regex -- control characters are what this removes
  const cleaned = base.replace(/[\u0000-\u001f\u007f]/g, "").trim();
  if (cleaned === "" || cleaned === "." || cleaned === "..") return "file";
  return [...cleaned].slice(0, MAX_ATTACHMENT_NAME_LENGTH).join("");
}

/** Markdown that shows the attachment: an image for an image, otherwise a link. */
export function markdownFor(filename: string, mime: string, path: string): string {
  const label = filename.replace(/[\\[\]]/g, "\\$&");
  // `(` and `)` are left alone by encodeURIComponent and would end the link early.
  const target = path.replace(/[()]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
  return `${IMAGE_TYPES.has(mime) ? "!" : ""}[${label}](${target})`;
}

/** Bytes that have arrived, and where they wait until they are kept (`storeReceived`) or taken away. */
export interface Received extends Stored {
  readonly temporary: string;
}

/** Writes the body to a file of its own, refusing it once it is larger than `limit`; its SHA-256 names where it goes. */
export async function receiveBytes(incoming: string, body: ReadableStream<Uint8Array> | null, limit: number = MAX_ATTACHMENT_BYTES): Promise<Received> {
  const temporary = join(incoming, randomUUID());
  await mkdir(incoming, { recursive: true });
  const hash = createHash("sha256");
  let size = 0;
  const count = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      size += chunk.length;
      if (size > limit) {
        done(new AttachmentTooLargeError(limit));
        return;
      }
      hash.update(chunk);
      done(null, chunk);
    },
  });
  try {
    await pipeline(body === null ? Readable.from([]) : Readable.fromWeb(body as import("node:stream/web").ReadableStream), count, createWriteStream(temporary));
    return { key: hash.digest("hex"), size, temporary };
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/** The first bytes of a file, which say what kind of picture it is. */
export async function headOf(path: string): Promise<Uint8Array> {
  const file = await open(path, "r");
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(16), 0, 16, 0);
    return buffer.subarray(0, bytesRead);
  } finally {
    await file.close();
  }
}

/**
 * Puts what arrived in its place and has `record` say whose it is. Putting the file in place, recording it, and taking it
 * away again when that is refused happen for one upload of these bytes at a time: otherwise one upload's cleanup could
 * remove the file another just recorded.
 */
export function storeReceived<T>(db: DbPool, { store, underLock }: AttachmentFiles, received: Received, record: (tx: DbTx) => Promise<T>): Promise<T> {
  return underLock(received.key, async () => {
    const created = !(await store.has(received.key));
    if (created) await store.put(received.key, received.temporary, received.size);
    try {
      return await db.transaction(record);
    } catch (error) {
      // Refused after all, as when the Run ended meanwhile: a file this upload added, and nothing refers to, goes.
      if (created) {
        const [kept] = await db.select({ id: attachments.id }).from(attachments).where(eq(attachments.storageKey, received.key)).limit(1);
        if (kept === undefined) await store.remove(received.key);
      }
      throw error;
    }
  });
}

function toDto(row: Row): AttachmentDto {
  const path = attachmentPath(row.id, row.filename);
  return {
    id: row.id,
    filename: row.filename,
    mime: row.mime,
    size_bytes: row.sizeBytes,
    conversation_id: row.conversationId,
    created_by: row.createdBy,
    created_at: row.createdAt.toISOString(),
    path,
    markdown: markdownFor(row.filename, row.mime, path),
  };
}

/**
 * The conversation the uploader may attach a file to, as `to` names it; refused otherwise. A thread that has no
 * reply yet does not exist: the file then belongs to the conversation the thread is under, which the same people
 * see, so that uploading makes no empty thread for anyone to follow (T-331). Its first reply makes the thread.
 */
async function uploadTarget(tx: DbTx, uploader: Actor, to: string) {
  if (uploader.run !== undefined) await holdRunLive(tx, uploader.run.id);
  const target = parseTarget(to);
  if (target.type === "dm") await ensureDirectConversation(tx, uploader.id, target.handle);
  const found = await findConversation(tx, uploader.id, target);
  // No thread yet: the file goes to the conversation it would be under, and the message it would be under is kept, to be
  // read again once that conversation is locked (`createAttachment`).
  const under = found === undefined && target.type === "thread" ? await threadRootMessage(tx, uploader.id, target) : undefined;
  const conversation = found ?? under?.parent;
  if (conversation === undefined) throw new ConversationNotFoundError(to);
  if (conversation.archivedAt !== null) throw new ConversationArchivedError(to);
  // A thread under a direct message is kept to read only (T-669); what is attached there already still downloads.
  refuseDirectThread(conversation, to);
  return { conversation, underMessageId: under?.message.id };
}

/** Records stored bytes as an attachment of the conversation `to` names, which the uploader must be able to see. */
export async function createAttachment(
  tx: DbTx,
  uploader: Actor,
  upload: {
    readonly to: string;
    readonly filename: string;
    readonly mime: string;
    readonly stored: Stored;
    /** A picture's size, as read from its header (`pictureSize`). */
    readonly size?: PictureSize | undefined;
  },
): Promise<AttachmentDto> {
  const { conversation, underMessageId } = await uploadTarget(tx, uploader, upload.to);
  await lockConversationsInOrder(tx, conversation.kind === "thread" ? [conversation.id, conversation.rootId] : [conversation.id]);
  await assertNotArchived(tx, conversation, upload.to);
  if (underMessageId !== undefined) {
    // The owner may have deleted the thread under it meanwhile (conversations/threadDelete.ts), which holds this lock.
    const [under] = await tx.select({ metadata: messages.metadata }).from(messages).where(eq(messages.id, underMessageId));
    if (under === undefined || isThreadDeletedMark(under.metadata)) throw new ConversationNotFoundError(upload.to, threadDeletedText(upload.to));
  }

  const [row] = await tx
    .insert(attachments)
    .values({
      conversationId: conversation.id,
      filename: upload.filename,
      mime: upload.mime,
      sizeBytes: upload.stored.size,
      storageKey: upload.stored.key,
      createdBy: uploader.id,
      ...(upload.size === undefined ? {} : { width: upload.size.width, height: upload.size.height }),
    })
    .returning();
  if (row === undefined) throw new Error("INSERT ... RETURNING produced no row");
  return toDto(row);
}

/**
 * Whether the actor may see an attachment, with the conversation it belongs to joined as `conversations` and that
 * one's root as `root`: when the actor sees that conversation. The owner signed in to the web page also sees one that
 * belongs to a direct conversation of two others, or a thread under one, which they may read (`observable`); one that
 * belongs to a Task's or a Doc's conversation goes by `visibleTo` alone.
 */
const attachmentVisibleTo = (actor: Actor): SQL | undefined => (isOwnerWebSession(actor) ? or(visibleTo(actor.id), observable) : visibleTo(actor.id));

/** The attachment, when it exists and the actor may see it (`attachmentVisibleTo`). */
export async function findAttachment(db: DbPool, actor: Actor, id: string): Promise<Row> {
  if (!isUuid(id)) throw new AttachmentNotFoundError(id);
  const [row] = await db
    .select({ attachment: attachments })
    .from(attachments)
    .innerJoin(conversations, eq(conversations.id, attachments.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(eq(attachments.id, id.toLowerCase()), attachmentVisibleTo(actor)))
    .limit(1);
  if (row === undefined) throw new AttachmentNotFoundError(id);
  return row.attachment;
}

/** At most this many attachments' sizes are looked up for one page of messages. */
const MAX_SIZED_LINKS = 200;
const ATTACHMENT_LINK = /\/api\/attachments\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi;

/** The attachments a text links to, by id, each once. */
export const linkedAttachments = (text: string): string[] => [...new Set(Array.from(text.matchAll(ATTACHMENT_LINK), ([, id]) => (id ?? "").toLowerCase()))];

/**
 * The size of each picture the texts link to that the actor may see (`attachmentVisibleTo`) and whose size was kept
 * on upload, by attachment id (T-1133): what a page needs to keep the pictures' places before they load. One query
 * for the first `MAX_SIZED_LINKS` linked attachments; no file is read.
 */
export async function linkedPictureSizes(db: DbPool, actor: Actor, texts: readonly string[]): Promise<Record<string, PictureSize>> {
  const ids = new Set<string>();
  for (const text of texts) {
    for (const [, id] of text.matchAll(ATTACHMENT_LINK)) if (id !== undefined && ids.size < MAX_SIZED_LINKS) ids.add(id.toLowerCase());
  }
  if (ids.size === 0) return {};
  const rows = await db
    .select({ id: attachments.id, width: attachments.width, height: attachments.height })
    .from(attachments)
    .innerJoin(conversations, eq(conversations.id, attachments.conversationId))
    .innerJoin(root, isRootOfConversation)
    .where(and(inArray(attachments.id, [...ids]), isNotNull(attachments.width), attachmentVisibleTo(actor)));
  const sizes: Record<string, PictureSize> = {};
  for (const { id, width, height } of rows) if (width !== null && height !== null) sizes[id] = { width, height };
  return sizes;
}

/**
 * The files of attachments, each named by its SHA-256 and shared by every attachment of the same bytes. Putting one in
 * place and recording it, making its preview, and taking it away when no attachment uses it happen for one file at a
 * time, in the one server process that writes the files: otherwise one could remove what another just recorded, or
 * make a preview of a file just taken away.
 */
export interface AttachmentFiles {
  readonly store: FileStore;
  underLock<T>(key: string, work: () => Promise<T>): Promise<T>;
  /** Makes a picture's preview (preview.ts), unless no attachment uses the file any more: then answers false. */
  ensurePreview(key: string): Promise<boolean>;
  /**
   * After attachments were deleted (conversations/threadDelete.ts, T-1493): takes away each file, with its preview,
   * that no attachment uses by then. Answers how many could not be taken away; their failures are logged.
   */
  removeUnused(keys: readonly string[]): Promise<number>;
}

export function attachmentFiles(db: DbPool, store: FileStore): AttachmentFiles {
  /** For each file name (its SHA-256), the work on it last queued; each waits for the one before. */
  const locks = new Map<string, Promise<unknown>>();
  const underLock = <T>(key: string, work: () => Promise<T>): Promise<T> => {
    const done = (locks.get(key) ?? Promise.resolve()).then(work);
    const settled = done.catch(() => undefined);
    locks.set(key, settled);
    void settled.then(() => {
      if (locks.get(key) === settled) locks.delete(key);
    });
    return done;
  };
  const previews = previewMaker(store);
  const used = async (key: string): Promise<boolean> =>
    (await db.select({ id: attachments.id }).from(attachments).where(eq(attachments.storageKey, key)).limit(1)).length > 0;
  return {
    store,
    underLock,
    ensurePreview: (key) => underLock(key, async () => (await used(key)) && previews.ensure(key)),
    async removeUnused(keys) {
      let failed = 0;
      for (const key of new Set(keys)) {
        try {
          // oxlint-disable-next-line no-await-in-loop -- one file at a time; each waits only for work on that file.
          await underLock(key, async () => {
            if (await used(key)) return;
            await store.remove(previewKeyOf(key));
            await store.remove(key);
          });
        } catch (error) {
          failed += 1;
          console.error(`The file ${key}, which no attachment uses now, could not be taken away:`, error);
        }
      }
      return failed;
    },
  };
}

/**
 * `POST /api/attachments?to=<target>&name=<file name>` with the file as the
 * body, and `GET /api/attachments/<id>[/<file name>][?preview=1]`. Mounted behind
 * the API's authentication.
 */
export function serveAttachments(app: Hono<{ Variables: { actor: Actor } }>, { db, files }: { db: DbPool; files: AttachmentFiles }): void {
  const { store } = files;
  app.post("/api/attachments", async (c) => {
    const to = c.req.query("to");
    if (to === undefined || to.trim() === "") throw new InvalidRequestError("Say which conversation the file is for with ?to=<#channel, @handle, T-42, D-12 or id>.");
    const declared = Number(c.req.header("content-length") ?? "0");
    if (declared > MAX_ATTACHMENT_BYTES) throw new AttachmentTooLargeError(MAX_ATTACHMENT_BYTES);

    // Refused before a byte is kept: a file for a conversation one may not post in is never stored.
    await db.transaction((tx) => uploadTarget(tx, c.var.actor, to.trim()));
    const received = await receiveBytes(store.incoming, c.req.raw.body);
    const stored = { key: received.key, size: received.size };
    const mime = mimeOf(c.req.header("content-type"));
    // Read from the header only, before the file goes to the store: the page keeps a picture's place by it (T-1133).
    const size = await pictureSize(received.temporary, mime);
    const attachment = await storeReceived(db, files, received, (tx) =>
      createAttachment(tx, c.var.actor, {
        to: to.trim(),
        filename: cleanFilename(c.req.query("name")),
        mime,
        stored,
        size,
      }),
    ).finally(() => rm(received.temporary, { force: true }));
    // Made now, so that the picture shows quickly the first time someone opens the message; not waited for.
    if (wantsPreview(attachment.mime, attachment.size_bytes)) void files.ensurePreview(received.key);
    const response: AttachmentResponse = { attachment };
    return c.json(response, 201);
  });

  /** With `?preview=1`, a picture's smaller copy where it has one (preview.ts); otherwise, and for anything else, the file itself. */
  const download = async (c: { var: { actor: Actor }; req: { param(name: "id"): string; query(name: "preview"): string | undefined } }): Promise<Response> => {
    const id = c.req.param("id");
    const row = await findAttachment(db, c.var.actor, id);
    const wanted = c.req.query("preview") === "1" && wantsPreview(row.mime, row.sizeBytes);
    let file = wanted ? await store.get(previewKeyOf(row.storageKey)) : undefined;
    if (wanted && file === undefined && (await files.ensurePreview(row.storageKey))) file = await store.get(previewKeyOf(row.storageKey));
    const served = file ?? (await store.get(row.storageKey));
    if (served === undefined) {
      console.error(`Attachment ${row.id} has no file under ${row.storageKey}.`);
      throw new AttachmentNotFoundError(id);
    }
    const filename = file === undefined ? row.filename : previewFilename(row.filename);
    const ascii = filename.replace(/[^\x20-\x7e]|["\\]/g, "_");
    return new Response(Readable.toWeb(served.body) as ReadableStream, {
      headers: {
        "content-type": file === undefined ? row.mime : "image/webp",
        "content-length": String(served.size),
        "content-disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`,
        "x-content-type-options": "nosniff",
        // Should it be opened anyway, it is a page that can do nothing.
        "content-security-policy": "default-src 'none'; sandbox",
        // It never changes; only whoever asked for it may keep it.
        "cache-control": "private, max-age=31536000, immutable",
      },
    });
  };
  app.get("/api/attachments/:id", download);
  app.get("/api/attachments/:id/:name", download);
}
