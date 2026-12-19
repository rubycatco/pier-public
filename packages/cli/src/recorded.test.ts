import { describe, expect, it } from "vitest";

import { LINKS_MAX_NODES, type LinkNodeDto, type LinksResponse, type LinkTaskNodeDto } from "@pier/shared/protocol";

import { formatRecorded, recordedRows } from "./recorded.ts";

function task(ref: string, side: LinkTaskNodeDto["side"], more: Partial<LinkTaskNodeDto> = {}): LinkTaskNodeDto {
  return { id: ref, kind: "task", side, depth: side === "center" ? 0 : 1, ref, title: `Work ${ref}`, status: "done", assignee: null, created_by: null, prs: [], reports: [], ...more };
}

const doc = (ref: string, side: LinkNodeDto["side"]): LinkNodeDto => ({ id: ref, kind: "doc", side, depth: 1, ref, title: `Plan ${ref}` });

describe("recordedRows", () => {
  it("lists the recorded relations of a Task both ways, and leaves names out", () => {
    const links: LinksResponse = {
      center: "T-5",
      nodes: [
        task("T-5", "center", {
          status: "in_progress",
          reports: [
            { kind: "created", ref: "T-4:11", at: "2026-12-13T13:23:09.683Z" },
            { kind: "result", ref: "T-4:13", at: "2026-12-13T16:30:18.591Z" },
          ],
          prs: [
            { pr: "acme/app#2", url: null, state: "merged", deployed: true },
            { pr: "acme/app#3", url: null, state: "merged" },
            { pr: "acme/app#4", url: null, state: "open" },
          ],
        }),
        task("T-4", "up"),
        doc("D-8", "up"),
        task("T-3", "up", { title: null, status: "todo" }),
        doc("D-9", "up"),
        task("T-6", "down", { status: "waiting" }),
        task("T-7", "down"),
      ],
      edges: [
        { from: "T-4", to: "T-5", relations: ["made_from"], at: "T-4:9" },
        { from: "D-8", to: "T-5", relations: ["outcome", "named_in_brief"], at: "T-5:2" },
        { from: "T-3", to: "T-5", relations: ["needed_by"] },
        { from: "D-9", to: "T-5", relations: ["named_in_brief"], at: "T-5:2" },
        { from: "T-5", to: "T-6", relations: ["made_from", "needed_by"], at: "T-5:7" },
        { from: "T-5", to: "T-7", relations: ["named_in_result"] },
        // Not touching the center: left out.
        { from: "T-6", to: "T-7", relations: ["needed_by"] },
      ],
      truncated: false,
    };
    expect(recordedRows(links)).toEqual([
      { label: "origin", text: "T-4:9  in T-4  done  Work T-4" },
      { label: "needs", text: "T-3  todo  (a Task you cannot see)" },
      { label: "outcome", text: "D-8  Plan D-8" },
      { label: "made here", text: "T-6  waiting  Work T-6  (from T-5:7)" },
      { label: "needed by", text: "T-6  waiting  Work T-6" },
      { label: "reports", text: "created T-4:11 · result T-4:13" },
      { label: "PRs", text: "acme/app#2 merged, deployed · acme/app#3 merged · acme/app#4 open" },
    ]);
  });

  it("matches a thread by the answer's center, and says where a Task made there reported, not where it was made", () => {
    const center = "thread:#general:12";
    const links: LinksResponse = {
      center,
      nodes: [
        { id: center, kind: "thread", side: "center", depth: 0, root: "#general:12", conversation_target: "#general", seq: 12, conversation_kind: "channel", sender_handle: "ada", excerpt: "A topic" },
        task("T-9", "down", { reports: [{ kind: "created", ref: "#general:12:4", at: "2026-12-13T13:23:09.683Z" }] }),
        task("T-10", "down"),
      ],
      edges: [
        { from: center, to: "T-9", relations: ["made_from", "reports_here"], at: "#general:12:3" },
        { from: center, to: "T-10", relations: ["reports_here"] },
      ],
      truncated: false,
    };
    expect(recordedRows(links)).toEqual([
      { label: "made here", text: "T-9  done  Work T-9  (from #general:12:3)" },
      { label: "reports here", text: "T-9  done  Work T-9  (created #general:12:4)" },
      { label: "reports here", text: "T-10  done  Work T-10" },
    ]);
  });

  it("lists a message a Task was made from by itself", () => {
    const links: LinksResponse = {
      center: "T-2",
      nodes: [
        task("T-2", "center"),
        { id: "#general:4", kind: "message", side: "up", depth: 1, ref: "#general:4", conversation_target: "#general", seq: 4, conversation_kind: "channel", sender_handle: "bob", excerpt: "Can someone look?" },
      ],
      edges: [{ from: "#general:4", to: "T-2", relations: ["made_from"], at: "#general:4" }],
      truncated: false,
    };
    expect(recordedRows(links)).toEqual([{ label: "origin", text: "#general:4  @bob  Can someone look?" }]);
  });
});

function docCenter(count: number, truncated: boolean): LinksResponse {
  const tasks = Array.from({ length: count }, (_, index) => task(`T-${index + 10}`, "down"));
  return {
    center: "D-3",
    nodes: [{ ...doc("D-3", "center"), depth: 0 }, ...tasks],
    edges: tasks.map((each) => ({ from: "D-3", to: each.id, relations: ["outcome" as const] })),
    truncated,
  };
}

describe("formatRecorded", () => {
  it("starts with a blank line and aligns its rows", () => {
    expect(formatRecorded("D-3", { links: docCenter(2, false) })).toBe(
      "\n\nRecorded around D-3:\n  outcome  T-10  done  Work T-10\n  outcome  T-11  done  Work T-11",
    );
  });

  it("says some may be missing only when the graph was cut at its limit", () => {
    const full = formatRecorded("D-3", { links: docCenter(LINKS_MAX_NODES - 1, true) });
    expect(full.endsWith(`\nPier reads at most ${LINKS_MAX_NODES} nodes around it, so some may be missing here.`)).toBe(true);
    // Cut deeper than the center's own neighbours: nothing listed here is missing.
    expect(formatRecorded("D-3", { links: docCenter(3, true) })).not.toContain("missing");
    // Exactly at the limit with nothing cut.
    expect(formatRecorded("D-3", { links: docCenter(LINKS_MAX_NODES - 1, false) })).not.toContain("missing");
  });

  it("says when nothing is recorded, and why it could not be read", () => {
    expect(formatRecorded("T-1", { links: { center: "T-1", nodes: [task("T-1", "center")], edges: [], truncated: false } })).toBe(
      "\n\nNothing is recorded around T-1 beyond the references above.",
    );
    expect(formatRecorded("T-1", { error: "The server answered 502." })).toBe("\n\nIts recorded relations could not be read: The server answered 502.");
  });
});
