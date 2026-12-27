import { describe, expect, it, vi } from "vitest";

import { ApiError, createApi } from "../api/client.ts";
import { createOpening, type Opening } from "./opening.ts";

const served = () => vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ actor: { id: "a1" }, entries: [] })));
const pathsOf = (request: ReturnType<typeof served>) => request.mock.calls.map(([path]) => String(path));
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const FIRSTS: readonly (readonly [string, (opening: Opening) => void, (opening: Opening) => void])[] = [
  ["the socket is ready first", (opening) => opening.connected(), (opening) => opening.confirmed()],
  ["the reader is confirmed first", (opening) => opening.confirmed(), (opening) => opening.connected()],
];

describe("a page opened from what was kept", () => {
  it.each(FIRSTS)("reads each list once, after both, when %s", async (_, first, second) => {
    const [opening, request] = [createOpening(), served()];
    const api = createApi(undefined, { fetch: request, opening });
    const reads = Promise.all([api.inbox(), api.channels()]);
    await settle();
    expect(pathsOf(request)).toEqual([]);
    first(opening);
    await settle();
    expect(pathsOf(request)).toEqual([]);
    second(opening);
    await reads;
    expect(pathsOf(request)).toEqual(["/api/inbox", "/api/channels"]);
    expect(opening.reads()).toBeUndefined();
  });

  it("asks who is signed in without waiting", async () => {
    const request = served();
    await createApi(undefined, { fetch: request, opening: createOpening() }).me();
    expect(pathsOf(request)).toEqual(["/api/me"]);
  });

  it("refuses what would change something until the reader is confirmed, and does not send it later", async () => {
    const [opening, request] = [createOpening(), served()];
    const api = createApi(undefined, { fetch: request, opening });
    const file = new File(["x"], "x.txt");
    const writes = [
      () => api.send("#general", "hello", "key"), () => api.markRead("#general", 3), () => api.decideTask("T-1", "approve", {}),
      () => api.answerTask("T-1", { answer: "yes" }), () => api.updateTask("T-1", { status: "canceled" }), () => api.attach("#general", file),
    ];
    for (const write of writes) await expect(write()).rejects.toBeInstanceOf(ApiError);
    opening.confirmed();
    opening.connected();
    await settle();
    expect(pathsOf(request)).toEqual([]);
    await api.markRead("#general", 3);
    expect(pathsOf(request)).toHaveLength(1);
  });

  it("may write as soon as the reader is confirmed, though the socket is slow", async () => {
    const [opening, request] = [createOpening(), served()];
    opening.confirmed();
    await createApi(undefined, { fetch: request, opening }).markRead("#general", 3);
    expect(pathsOf(request)).toHaveLength(1);
  });

  it("says once that what waited brings the page up to date", () => {
    const opening = createOpening();
    expect([opening.confirmed(), opening.confirmed()]).toEqual([true, false]);
  });

  it("does not run the server's deadline while it waits", async () => {
    const timeout = vi.spyOn(AbortSignal, "timeout");
    try {
      void createApi(undefined, { fetch: served(), opening: createOpening() }).inbox();
      await settle();
      expect(timeout).not.toHaveBeenCalled();
    } finally {
      timeout.mockRestore();
    }
  });
});
