import { hashKey, QueryObserver } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";

import type { MeResponse } from "@pier/shared/protocol";

import { placeFromHash } from "../routes.ts";
import { createPageQueryClient } from "../sync/queryRefresh.ts";
import { createKept } from "./keptPage.ts";

const alice: MeResponse = { actor: { id: "a", handle: "alice", kind: "human", role: "owner", avatar_seed: null } };
const keptOf = (...lists: readonly (readonly [readonly string[], unknown])[]) =>
  createKept(alice, Promise.resolve(alice), new Map(lists.map(([key, list]) => [hashKey(key), list])));
const channels = ["channels"];

describe("a page that stands on what the browser kept", () => {
  it("draws a kept list until the server's answer comes, and never puts it in the cache", async () => {
    const kept = keptOf([channels, "kept"]);
    const queries = createPageQueryClient(kept);
    const answer = Promise.withResolvers<string>();
    const observer = new QueryObserver(queries, { queryKey: channels, queryFn: () => answer.promise });
    const stop = observer.subscribe(() => undefined);
    expect(observer.getCurrentResult()).toMatchObject({ data: "kept", isPlaceholderData: true, fetchStatus: "fetching" });
    expect(queries.getQueryData(channels)).toBeUndefined();
    expect(kept.drawing).toBe(true);

    answer.resolve("now");
    await expect.poll(() => observer.getCurrentResult().data).toBe("now");
    expect(observer.getCurrentResult().isPlaceholderData).toBe(false);
    kept.answered(hashKey(channels));
    expect(kept.drawing).toBe(false);
    // Once answered it is not drawn again, even if the list has to be read from nothing.
    queries.removeQueries({ queryKey: channels });
    const later = new QueryObserver(queries, { queryKey: channels, queryFn: () => new Promise<string>(() => undefined) });
    const stopLater = later.subscribe(() => undefined);
    expect(later.getCurrentResult().data).toBeUndefined();
    stop();
    stopLater();
    queries.clear();
  });

  it("goes away when the list cannot be read, and leaves alone a query with a placeholder of its own", async () => {
    const queries = createPageQueryClient(keptOf([channels, "kept"], [["inbox"], "kept"]));
    const failing = new QueryObserver<string>(queries, { queryKey: channels, retry: false, queryFn: () => Promise.reject(new Error("no")) });
    const stop = failing.subscribe(() => undefined);
    await expect.poll(() => failing.getCurrentResult().status).toBe("error");
    expect(failing.getCurrentResult().data).toBeUndefined();
    const own = new QueryObserver<string>(queries, { queryKey: ["inbox"], placeholderData: "its own", enabled: false });
    expect(own.getCurrentResult().data).toBe("its own");
    stop();
    queries.clear();
  });

  it("says which places it can fill", () => {
    const kept = keptOf([channels, 1], [["inbox"], 1], [["inbox", "activity"], 1], [["tasks", "open"], 1], [["tasks", "closed"], 1], [["timeline", "#general"], 1]);
    const fills = (hash: string): boolean => kept.fills(placeFromHash(hash));
    for (const hash of ["#/", "#/activity", "#/board", "#/c/general"]) expect(fills(hash), hash).toBe(true);
    for (const hash of ["#/threads", "#/c/design", "#/dm/alice", "#/d/D-1", "#/docs"]) expect(fills(hash), hash).toBe(false);
  });
});
