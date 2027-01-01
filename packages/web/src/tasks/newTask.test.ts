import { describe, expect, it } from "vitest";

import { boardHome, creationBody, creationContext, draftFor, newDraft, resolveStart, type TaskStart } from "./newTask.ts";

const home = { kind: "channel", id: "dev", target: "#dev", name: "dev" } as const;
const work = { ref: "D-2", home };
const restricted = { ...work, home: { ...home, kind: "private", id: "private" } } as const;
const board = { kind: "board", home: null, outcome: work.ref } as const;
const draft = { ...newDraft(board, "attempt"), title: " Check it ", brief: " First line\nSecond line " };

describe("New Task defaults", () => {
  it("uses only active filters, giving the channel Board precedence over saved filters", () => {
    expect(boardHome(undefined, "none", undefined)).toBeUndefined();
    expect(boardHome(undefined, "#dev", undefined)).toBe("#dev");
    expect(boardHome(undefined, "#other", work.ref)).toBeUndefined();
    expect(boardHome("#dev", "#other", work.ref)).toBe("#dev");
    expect(boardHome("#dev", "#other", undefined)).toBe("#dev");
  });

  it("waits for a channel and pins a loaded timeline when a new channel gets the old name", () => {
    const origin = { kind: "global", place: { kind: "conversation", target: "#dev:2" } } as const;
    expect(resolveStart(origin, undefined)).toBeUndefined();
    expect(resolveStart(origin, [])).toBeUndefined();
    expect(resolveStart(origin, [home], restricted.home)?.home?.id).toBe("private");
    expect(resolveStart(origin, [home])?.home?.id).toBe("dev");
  });

  it("keeps drafts separate across views, work and replacement channels, and follows a rename", () => {
    const channel: TaskStart = { kind: "global", home };
    const renamed: TaskStart = { kind: "global", home: { ...home, target: "#studio" } };
    expect(draftFor(renamed)).toBe(draftFor(channel));
    const starts: TaskStart[] = [board, { ...board, outcome: "D-3" }, { ...board, home }, channel, { ...channel, home: restricted.home }];
    expect(new Set(starts.map(draftFor)).size).toBe(starts.length);
  });

  it("checks the Doc first, submits its Home with the brief and leaves out the source when detached", () => {
    expect(creationBody(board, draft, creationContext(board, draft))).toBeUndefined();
    const fields = { title: "Check it", brief: "First line\nSecond line", home: home.id, idempotency_key: draft.key };
    expect(creationBody(board, draft, creationContext(board, draft, work))).toEqual({ ...fields, from_doc: { doc: work.ref } });
    const detached = { ...draft, outcome: false, home };
    expect(creationBody(board, detached, creationContext(board, detached, work))).toEqual(fields);
    const everyone = { ...draft, home: null, brief: " " };
    expect(creationBody(board, everyone, creationContext(board, everyone, work))).toEqual({
      title: "Check it", from_doc: { doc: work.ref }, idempotency_key: draft.key,
      home: null,
    });
  });

  it("sends the model that was chosen for whoever gets the Task, and none without an assignee", () => {
    const model = { name: "codex-gpt-6-sol-high", runtime: "codex", effort: "high" };
    const start: TaskStart = { kind: "global", home };
    const chosen = { ...newDraft(start, "attempt"), title: "Check it", model };
    expect(creationBody(start, { ...chosen, assignee: "keel" }, creationContext(start, chosen))).toMatchObject({ assignee: "keel", model: model.name });
    expect(creationBody(start, chosen, creationContext(start, chosen))).not.toHaveProperty("model");
    expect(creationBody(start, { ...chosen, assignee: "keel", model: null }, creationContext(start, chosen))).not.toHaveProperty("model");
  });

  it("pins a private Doc when restored and refuses to couple it to a different channel", () => {
    const switched = { ...draft, home };
    expect(creationBody(board, switched, creationContext(board, switched, restricted))).toMatchObject({ home: "private" });
    const elsewhere = { ...board, home };
    expect(creationBody(elsewhere, draft, creationContext(elsewhere, draft, restricted))).toBeUndefined();
    const plain = { ...draft, outcome: false };
    expect(creationBody(elsewhere, plain, creationContext(elsewhere, plain, restricted))?.home).toBe("dev");
  });
});
