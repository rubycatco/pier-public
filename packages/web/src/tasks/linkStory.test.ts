import { describe, expect, it } from "vitest";

import type { LinkEdgeDto, LinkNodeDto, LinksResponse } from "@pier/shared/protocol";

import { linkStory, mentionTags, storyIsEmpty } from "./linkStory.ts";

const task = (ref: string, side: LinkNodeDto["side"], depth: number): LinkNodeDto => ({
  id: ref,
  kind: "task",
  side,
  depth,
  ref,
  title: `title of ${ref}`,
  status: "done",
  assignee: "scout",
  created_by: "bob",
  prs: [],
  reports: [],
});

const message = (ref: string, depth: number): LinkNodeDto => ({
  id: ref,
  kind: "message",
  side: "up",
  depth,
  ref,
  conversation_target: "#general",
  seq: 1,
  conversation_kind: "channel",
  sender_handle: "alice",
  excerpt: "Shall we?",
});

const doc = (ref: string, side: LinkNodeDto["side"], depth: number): LinkNodeDto => ({ id: ref, kind: "doc", side, depth, ref, title: `doc ${ref}` });

const links = (center: string, nodes: LinkNodeDto[], edges: LinkEdgeDto[]): LinksResponse => ({ center, nodes, edges, truncated: false });

const ids = (items: readonly { readonly node: LinkNodeDto }[]) => items.map((item) => item.node.id);

describe("linkStory", () => {
  it("tells the chain a Task was made from, oldest first, and keeps names apart from recorded relations", () => {
    // As T-602: made from T-596, itself made from a DM; its brief names D-86 and three messages of T-596.
    const story = linkStory(
      links(
        "T-602",
        [task("T-602", "center", 0), task("T-596", "up", 1), doc("D-86", "up", 1), message("T-596:5", 1), message("dm:alice+pick:517", 2), doc("D-3", "up", 2), task("T-679", "down", 1)],
        [
          { from: "T-596", to: "T-602", relations: ["made_from"] },
          { from: "dm:alice+pick:517", to: "T-596", relations: ["made_from", "named_in_brief"] },
          { from: "D-86", to: "T-602", relations: ["named_in_brief"], at: "T-602:2" },
          { from: "T-596:5", to: "T-602", relations: ["named_in_brief"] },
          { from: "D-3", to: "T-596", relations: ["named_in_brief"] },
          { from: "T-602", to: "T-679", relations: ["named_in_brief"] },
        ],
      ),
    );
    expect(story.chain.map((node) => node.id)).toEqual(["dm:alice+pick:517", "T-596"]);
    expect(story.left).toEqual([]);
    expect(story.right).toEqual([]);
    expect(ids(story.names)).toEqual(["D-86", "T-596:5"]);
    expect(story.names[0]?.at).toBe("T-602:2");
    expect(ids(story.namedBy)).toEqual(["T-679"]);
    // D-3 is only in the outline: it is named in T-596's brief, not this one's.
    expect(story.further).toBe(1);
    expect(storyIsEmpty(story)).toBe(false);
  });

  it("puts what is needed first on the left, and on the right what was made from it and what waits for it", () => {
    // As T-670: made from a channel message, needed first by T-671 and T-672; its result names a Doc and T-672.
    const story = linkStory(
      links(
        "T-670",
        [task("T-670", "center", 0), message("#general:354", 1), task("T-668", "up", 1), task("T-671", "down", 1), task("T-672", "down", 1), task("T-680", "down", 1), doc("D-99", "down", 1)],
        [
          { from: "#general:354", to: "T-670", relations: ["made_from", "named_in_brief"] },
          { from: "T-668", to: "T-670", relations: ["needed_by"] },
          { from: "T-670", to: "T-671", relations: ["needed_by", "named_in_brief"] },
          { from: "T-670", to: "T-672", relations: ["needed_by", "named_in_brief", "named_in_result"] },
          { from: "T-670", to: "T-680", relations: ["made_from"] },
          { from: "T-670", to: "D-99", relations: ["named_in_result"] },
          { from: "T-672", to: "T-670", relations: ["named_in_result"] },
        ],
      ),
    );
    expect(story.chain.map((node) => node.id)).toEqual(["#general:354"]);
    expect(story.left.map(({ group, items }) => [group, ids(items)])).toEqual([["needs", ["T-668"]]]);
    expect(story.right.map(({ group, items }) => [group, ids(items)])).toEqual([
      ["made_from_it", ["T-680"]],
      ["waits_for_it", ["T-671", "T-672"]],
      ["result_names", ["D-99"]],
    ]);
    // T-672 is told once, as waiting for it, though its result also names the center.
    expect(story.namedBy).toEqual([]);
    expect(story.names).toEqual([]);
    expect(story.further).toBe(0);
  });

  it("says who names whom by the relation: a result names what it points to, a brief what points to it", () => {
    // T-1's result names T-2; T-3's result names T-1; T-1's brief names T-4; T-5's brief names T-1.
    const story = linkStory(
      links("T-1", [task("T-1", "center", 0), task("T-2", "down", 1), task("T-3", "up", 1), task("T-4", "up", 1), task("T-5", "down", 1)], [
        { from: "T-1", to: "T-2", relations: ["named_in_result"] },
        { from: "T-3", to: "T-1", relations: ["named_in_result"] },
        { from: "T-4", to: "T-1", relations: ["named_in_brief"] },
        { from: "T-1", to: "T-5", relations: ["named_in_brief"] },
      ]),
    );
    expect(ids(story.names)).toEqual(["T-2", "T-4"]);
    expect(ids(story.namedBy)).toEqual(["T-3", "T-5"]);
  });

  it("tells a node by its recorded relation even when a name joins it first", () => {
    const story = linkStory(
      links("T-1", [task("T-1", "center", 0), task("T-2", "down", 1)], [
        { from: "T-2", to: "T-1", relations: ["named_in_result"] },
        { from: "T-1", to: "T-2", relations: ["needed_by"] },
      ]),
    );
    expect(story.right.map(({ group, items }) => [group, ids(items)])).toEqual([["waits_for_it", ["T-2"]]]);
    expect(story.namedBy).toEqual([]);
  });

  it("tells a Doc's Tasks under it, and a thread's Tasks made in it", () => {
    const fromDoc = linkStory(
      links("D-12", [doc("D-12", "center", 0), task("T-1", "down", 1), task("T-2", "down", 1)], [
        { from: "D-12", to: "T-1", relations: ["outcome"] },
        { from: "D-12", to: "T-2", relations: ["named_in_brief"] },
      ]),
    );
    expect(fromDoc.right.map(({ group, items }) => [group, ids(items)])).toEqual([["under_it", ["T-1"]]]);
    expect(ids(fromDoc.namedBy)).toEqual(["T-2"]);
    const thread: LinkNodeDto = {
      id: "thread:#general:3",
      kind: "thread",
      side: "center",
      depth: 0,
      root: "#general:3",
      conversation_target: "#general",
      seq: 3,
      conversation_kind: "channel",
      sender_handle: "alice",
      excerpt: "Plan",
    };
    const fromThread = linkStory(
      links(thread.id, [thread, task("T-5", "down", 1)], [{ from: thread.id, to: "T-5", relations: ["made_from", "reports_here"], at: "#general:3:2" }]),
    );
    expect(fromThread.chain).toEqual([]);
    expect(fromThread.right.map(({ group, items }) => [group, ids(items), items[0]?.at])).toEqual([["made_from_it", ["T-5"], "#general:3:2"]]);
  });

  it("stops the chain after three steps and is empty with nothing around the center", () => {
    const story = linkStory(
      links(
        "T-9",
        [task("T-9", "center", 0), task("T-8", "up", 1), task("T-7", "up", 2), task("T-6", "up", 3), message("#general:1", 3)],
        [
          { from: "T-8", to: "T-9", relations: ["made_from"] },
          { from: "T-7", to: "T-8", relations: ["made_from"] },
          { from: "T-6", to: "T-7", relations: ["made_from"] },
          { from: "#general:1", to: "T-6", relations: ["made_from"] },
        ],
      ),
    );
    expect(story.chain.map((node) => node.id)).toEqual(["T-6", "T-7", "T-8"]);
    expect(story.further).toBe(1);
    expect(storyIsEmpty(linkStory(links("T-1", [task("T-1", "center", 0)], [])))).toBe(true);
  });
});

describe("mentionTags", () => {
  it("says what a Task joined by a recorded relation also is to the center, both ways, and leaves names untagged", () => {
    const tags = mentionTags(
      links("T-1", [task("T-1", "center", 0), task("T-2", "down", 1), task("T-3", "up", 1), doc("D-4", "up", 1), doc("D-5", "down", 1)], [
        { from: "T-1", to: "T-2", relations: ["made_from"] },
        { from: "T-2", to: "T-1", relations: ["needed_by"] },
        { from: "T-3", to: "T-1", relations: ["named_in_brief"] },
        { from: "D-4", to: "T-1", relations: ["outcome", "named_in_brief"] },
        { from: "T-1", to: "D-5", relations: ["named_in_result"] },
      ]),
    );
    expect([...tags]).toEqual([
      ["T-2", "made from it · needed first"],
      ["D-4", "part of"],
    ]);
  });
});
