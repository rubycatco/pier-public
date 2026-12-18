/**
 * Pictures' sizes (T-1133): read from the header on upload, and given with a page of messages that links to them, to
 * whoever may see them, so the web page keeps their places before they load.
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { eq } from "drizzle-orm";

import type { AttachmentResponse, ReadMessagesResponse } from "@pier/shared/protocol";

import type { Database, DbTx } from "../db/client.ts";
import { attachments } from "../db/schema.ts";
import { createConversation, createPgliteDatabase, seedWorkspace, violatedConstraint } from "../db/testing.ts";
import { createApp } from "../http/app.ts";
import { diskStore, type FileStore } from "./store.ts";

let database: Database;
let app: ReturnType<typeof createApp>;
let root: string;
/** How often a file was fetched from the store. */
let fetched = 0;
beforeAll(async () => {
  database = await createPgliteDatabase();
  root = await mkdtemp(join(tmpdir(), "pier-picture-sizes-"));
  const disk = diskStore(root);
  const store: FileStore = { ...disk, get: (key) => ((fetched += 1), disk.get(key)) };
  app = createApp({ db: database.db, isDraining: () => false, attachmentStore: store });
});
afterAll(async () => {
  await database.close();
  await rm(root, { recursive: true, force: true });
});

const frame = (width: number, height: number, background = "#3366cc") => sharp({ create: { width, height, channels: 3, background } });

async function upload(token: string, to: string, name: string, type: string, bytes: Uint8Array) {
  const response = await app.request(`/api/attachments?to=${encodeURIComponent(to)}&name=${name}`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": type }, body: bytes,
  });
  expect(response.status).toBe(201);
  return ((await response.json()) as AttachmentResponse).attachment;
}

const sizeOf = async (id: string) =>
  (await database.db.select({ width: attachments.width, height: attachments.height }).from(attachments).where(eq(attachments.id, id)))[0];

describe("a picture's size", () => {
  it("is kept on upload as the picture is shown: upright, one frame of an animation; not for a drawing, another file or one that cannot be read", async () => {
    const { owner, channelName } = await database.db.transaction((tx: DbTx) => seedWorkspace(tx));
    const to = `#${channelName}`;
    const frames = await Promise.all(["red", "blue", "green"].map((colour) => frame(40, 30, colour).png().toBuffer()));
    const uploads = {
      png: await upload(owner.token, to, "chart.png", "image/png", await frame(780, 380).png().toBuffer()),
      // Stored 40 wide and 30 high, shown turned a quarter: 30 wide and 40 high.
      turned: await upload(owner.token, to, "phone.jpg", "image/jpeg", await frame(40, 30).jpeg().withMetadata({ orientation: 6 }).toBuffer()),
      animated: await upload(owner.token, to, "loop.gif", "image/gif", await sharp(frames, { join: { animated: true } }).gif().toBuffer()),
      drawing: await upload(owner.token, to, "logo.svg", "image/svg+xml", Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="20"/>')),
      text: await upload(owner.token, to, "notes.txt", "text/plain", Buffer.from("not a picture")),
      broken: await upload(owner.token, to, "broken.png", "image/png", Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])),
    };
    const sizes = Object.fromEntries(await Promise.all(Object.entries(uploads).map(async ([name, { id }]) => [name, await sizeOf(id)] as const)));
    expect(sizes).toEqual({
      png: { width: 780, height: 380 },
      turned: { width: 30, height: 40 },
      animated: { width: 40, height: 30 },
      drawing: { width: null, height: null },
      text: { width: null, height: null },
      broken: { width: null, height: null },
    });
    // Both or neither, and never empty.
    for (const half of [{ width: 5 }, { height: 5 }, { width: 0, height: 5 }]) {
      expect(await violatedConstraint(database.db.update(attachments).set(half).where(eq(attachments.id, uploads.text.id)))).toBe("attachments_dimensions_check");
    }
    // The upload's answer is as it was.
    expect(Object.keys(uploads.png).toSorted()).toEqual(["conversation_id", "created_at", "created_by", "filename", "id", "markdown", "mime", "path", "size_bytes"]);
  });

  it("comes with a page read with include_previews=true, for each linked picture the reader may see, reading no file", async () => {
    const { owner, agent, channelName } = await database.db.transaction((tx: DbTx) => seedWorkspace(tx));
    const room = await database.db.transaction((tx: DbTx) => createConversation(tx, { kind: "private" }, [owner.id]));
    const channel = `#${channelName}`;
    const shared = await upload(owner.token, channel, "shared.png", "image/png", await frame(64, 48).png().toBuffer());
    const secret = await upload(owner.token, `#${room.name}`, "secret.png", "image/png", await frame(50, 70).png().toBuffer());
    const older = await upload(owner.token, channel, "older.png", "image/png", await frame(90, 10).png().toBuffer());
    // As one uploaded before sizes were kept.
    await database.db.update(attachments).set({ width: null, height: null }).where(eq(attachments.id, older.id));
    const text = await upload(owner.token, channel, "notes.txt", "text/plain", Buffer.from("notes"));
    const send = async (content: string) => {
      const response = await app.request(`/api/conversations/${encodeURIComponent(channel)}/messages`, {
        method: "POST", headers: { authorization: `Bearer ${owner.token}`, "content-type": "application/json" }, body: JSON.stringify({ content }),
      });
      expect(response.status).toBe(201);
    };
    // The private room's picture pasted where more people see the link than may see the picture.
    await send(`${shared.markdown}\n\n${secret.markdown}`);
    await send(`${older.markdown} ${text.markdown} and [a link](/api/attachments/${shared.id.toUpperCase()}/again.png) to one twice`);
    await send("/api/attachments/00000000-0000-4000-8000-000000000000/nothing.png");
    await send("no pictures");
    const read = async (token: string, query: string) => {
      const response = await app.request(`/api/conversations/${encodeURIComponent(channel)}/messages${query}`, { headers: { authorization: `Bearer ${token}` } });
      expect(response.status).toBe(200);
      return (await response.json()) as ReadMessagesResponse;
    };

    fetched = 0;
    expect((await read(owner.token, "?peek=true&include_previews=true")).image_sizes).toEqual({
      [shared.id]: { width: 64, height: 48 },
      [secret.id]: { width: 50, height: 70 },
    });
    expect((await read(agent.token, "?include_previews=true")).image_sizes).toEqual({ [shared.id]: { width: 64, height: 48 } });
    expect((await read(owner.token, "?peek=true&include_previews=true&after=3")).image_sizes).toEqual({});
    expect(fetched).toBe(0);
    expect(Object.keys(await read(owner.token, "?peek=true"))).not.toContain("image_sizes");
  });
});
