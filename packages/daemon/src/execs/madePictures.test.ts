import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EXEC_LIMITS } from "@pier/shared/protocol";

import { execPlace, type ExecPlace } from "./execPlace.ts";
import { leavePictures, sendPictures, takePictures, type SendOptions, type Taking } from "./madePictures.ts";
import { CALL_ID } from "./testing.ts";

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2]);
const WEBP = Buffer.from("RIFF\u0004\u0000\u0000\u0000WEBPVP8 ", "latin1");

let home: string;
let place: ExecPlace;
let server: Server | undefined;
beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "pier-made-pictures-"));
  place = execPlace(home, CALL_ID);
  await Promise.all([place.pictures, place.host].map((directory) => mkdir(directory, { recursive: true })));
});
afterEach(async () => {
  server?.closeAllConnections();
  server?.close();
  server = undefined;
  vi.restoreAllMocks();
  await rm(home, { recursive: true, force: true });
});

const put = (name: string, bytes: Buffer = PNG) => writeFile(join(place.pictures, name), bytes);

/** A server that answers with these, the last one from then on; 0 is no answer at all. */
async function answering(...statuses: number[]) {
  const asked: string[] = [];
  server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const { pathname, searchParams } = new URL(request.url ?? "", "http://pier");
      asked.push([request.method, pathname.replace(`/api/runner/execs/${CALL_ID}/made/`, ""), searchParams.get("name"), request.headers["content-type"], Buffer.concat(chunks).length, request.headers.authorization].join(" "));
      const status = statuses.length > 1 ? statuses.shift()! : statuses[0]!;
      if (status !== 0) response.writeHead(status).end();
    });
  });
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
  return { asked, serverUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}` };
}
/** Node without the sandbox, which only macOS has: that it holds is tried by each daemon (execSandboxCheck.ts). */
const taking = (extra: Partial<Taking> = {}): Taking => ({ place, reader: process.execPath, signal: new AbortController().signal, ...extra });
/** A reader that is no Node. */
async function readerThat(does: string): Promise<string> {
  const path = join(home, "reader");
  await writeFile(path, `#!/bin/sh\n${does}\n`);
  await chmod(path, 0o700);
  return path;
}

describe("taking the pictures an executor left", () => {
  it("takes the first four by their names into the place the model cannot reach, and tells of the others", async () => {
    await put("a b.png");
    await mkdir(join(place.pictures, "b.png"));
    await put("c.JPEG", JPEG);
    await put("d.webp", WEBP);
    await put("e.png");
    await put("notes.txt", Buffer.from("a fox"));
    await put(".hidden.png");
    expect(await takePictures(taking())).toEqual({
      made: [{ name: "a b.png", mime: "image/png" }, { name: "c.JPEG", mime: "image/jpeg" }, { name: "d.webp", mime: "image/webp" }],
      left: [{ name: "b.png", why: "it cannot be read" }, { name: "e.png", why: "only 4 are taken" }, { name: "notes.txt", why: "its name does not end in .png, .jpg or .webp" }],
    });
    expect(await Promise.all([1, 2, 3].map((at) => readFile(join(place.host, `made-${String(at)}`))))).toEqual([PNG, JPEG, WEBP]);
  });

  it("goes by what is in them, and by their size", async () => {
    await put("a.png", Buffer.from("<svg/>"));
    await put("b.png", Buffer.concat([PNG, Buffer.alloc(EXEC_LIMITS.pictureBytes)]));
    expect(await takePictures(taking())).toEqual({ left: [{ name: "a.png", why: "it is no PNG, JPEG or WebP picture" }, { name: "b.png", why: "it is larger than 5 MB" }] });
  });

  it("looks through the reader alone: when that is refused, not even their names are known", async () => {
    await put("a.png");
    vi.spyOn(console, "error").mockImplementation(() => {});
    const unread = { left: [{ why: "it could not be read" }] };
    expect(await takePictures(taking({ reader: await readerThat("exit 1") }))).toEqual(unread);
    expect(await takePictures(taking({ reader: undefined }))).toEqual(unread);
    // One that hangs is ended.
    expect(await takePictures(taking({ reader: await readerThat("exec sleep 60"), signal: AbortSignal.timeout(300) }))).toEqual({ left: [{ why: "there was no time left" }] });
  });

  it("says nothing where there are none, and of one that was not done only that it left some", async () => {
    await put(".DS_Store");
    expect([await takePictures(taking()), await leavePictures(taking())]).toEqual([{}, {}]);
    await put("a.png");
    expect(await leavePictures(taking())).toEqual({ left: [{ why: "it was not done" }] });
  });

  it("names so many of those that are missing, and counts the rest", async () => {
    await Promise.all(Array.from({ length: 11 }, (_, at) => put(`${String(at + 10)}.txt`)));
    const { left } = await takePictures(taking());
    expect(left).toHaveLength(9);
    expect(left?.at(-1)).toEqual({ name: "3 more", why: "they are not named here" });
  });
});

describe("sending them", () => {
  const made = [{ name: "a b.png", mime: "image/png" }, { name: "c.jpg", mime: "image/jpeg" }];
  const sending = (to: Partial<SendOptions>) => sendPictures(CALL_ID, place, made, { serverUrl: "http://127.0.0.1:1", runnerToken: "pier_rnr_example", signal: new AbortController().signal, retryMs: 5, ...to });
  beforeEach(() => Promise.all([writeFile(join(place.host, "made-1"), PNG), writeFile(join(place.host, "made-2"), JPEG)]));

  it("gives each its place, and tries again while the server is away or busy", async () => {
    const { asked, serverUrl } = await answering(503, 409, 204);
    expect(await sending({ serverUrl })).toEqual([]);
    const first = "PUT 1 a b.png image/png 11 Bearer pier_rnr_example";
    expect(asked).toEqual([first, first, first, "PUT 2 c.jpg image/jpeg 6 Bearer pier_rnr_example"]);
  });

  it("says which were refused, and with their place of which it does not know", async () => {
    const { asked, serverUrl } = await answering(404, 0);
    const over = new AbortController();
    const sent = sending({ serverUrl, signal: over.signal });
    await vi.waitFor(() => expect(asked).toHaveLength(2), { timeout: 10_000, interval: 10 });
    over.abort();
    expect(await sent).toEqual([{ name: "a b.png", why: "the server answered 404" }, { name: "c.jpg", why: "there was no time left", place: 2 }]);
  });

  it("sends nothing when it is over before it begins", async () => {
    const { asked, serverUrl } = await answering(204);
    expect((await sending({ serverUrl, signal: AbortSignal.abort() })).map((each) => each.place)).toEqual([1, 2]);
    expect(asked).toEqual([]);
  });
});
