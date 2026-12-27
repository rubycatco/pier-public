import { describe, expect, it } from "vitest";

import {
  foldForMatch,
  matchText,
  PALETTE_RECENT_SHOWN,
  PALETTE_RESULT_LIMIT,
  paletteItems,
  paletteSections,
  type PaletteItem,
  type PaletteSources,
} from "./commandPalette.ts";
import { GO_TO_KEYS } from "./keyboard.ts";
import { SHORTCUT_SECTIONS } from "./shortcutHelp.ts";
import { hashForTarget } from "./routes.ts";

const DEV = "11111111-1111-4111-8111-111111111111";
const DEVOPS = "22222222-2222-4222-8222-222222222222";
const SECRET = "33333333-3333-4333-8333-333333333333";
const OLD = "44444444-4444-4444-8444-444444444444";
const ME = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const KEEL = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const ALICE = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const GONE = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

const sources: PaletteSources = {
  meId: ME,
  showShortcuts: true,
  channels: [
    { id: DEV, kind: "channel", name: "dev", target: "#dev", archived_at: null, former_names: ["engineering"] },
    { id: DEVOPS, kind: "channel", name: "devops", target: "#devops", archived_at: null },
    { id: SECRET, kind: "private", name: "secret", target: "#secret", archived_at: null },
    { id: OLD, kind: "channel", name: "old", target: OLD, archived_at: "2026-12-01T00:00:00Z" },
  ],
  actors: [
    { id: ME, handle: "scout", kind: "agent", display_name: "Scout", archived_at: null },
    { id: KEEL, handle: "keel", kind: "agent", display_name: "Keel", archived_at: null },
    { id: ALICE, handle: "alice", kind: "human", display_name: "爱丽丝", archived_at: null },
    { id: GONE, handle: "gone", kind: "agent", display_name: "Gone", archived_at: "2026-12-01T00:00:00Z" },
  ],
  tasks: [
    { ref: "T-425", title: "⌘K 命令面板 + 全局快捷键", status: "in_progress" },
    { ref: "T-12", title: "Deploy the release", status: "done" },
    { ref: "T-425", title: "⌘K 命令面板 + 全局快捷键", status: "in_progress" },
  ],
  docs: [
    { ref: "D-2", title: "在这台机器上改 Pier 自己：须知", folder: "pier/guide" },
    { ref: "D-45", title: "部署手册", folder: null },
  ],
};

const items = paletteItems(sources);
const ranked = (query: string, recent: readonly string[] = []): readonly PaletteItem[] =>
  paletteSections(items, query, recent)[0]?.items ?? [];
const labels = (list: readonly PaletteItem[]): readonly string[] => list.map((item) => item.label);

describe("matching", () => {
  it("ranks the same text, its start, a word's start, anywhere, then letters in order", () => {
    expect(matchText("dev", "dev")).toEqual({ tier: 0, gap: 0 });
    expect(matchText("devops", "dev")).toEqual({ tier: 1, gap: 0 });
    expect(matchText("T-425", "425")).toEqual({ tier: 2, gap: 0 });
    expect(matchText("pier/guide", "guide")).toEqual({ tier: 2, gap: 0 });
    expect(matchText("Deploy the release", "lease")).toEqual({ tier: 3, gap: 0 });
    expect(matchText("Deploy the release", "dtr")).toEqual({ tier: 4, gap: 9 });
    expect(matchText("Deploy", "dpl")).toEqual({ tier: 4, gap: 1 });
    expect(matchText("Deploy", "xyz")).toBeUndefined();
    expect(matchText("Deploy", "")).toBeUndefined();
  });

  it("folds case and width, and finds Chinese by substring", () => {
    expect(foldForMatch("ＤＥＶ")).toBe("dev");
    expect(matchText("在这台机器上改 Pier 自己", foldForMatch("机器"))).toEqual({ tier: 3, gap: 0 });
    expect(matchText("部署手册", "部署")).toEqual({ tier: 1, gap: 0 });
  });
});

describe("palette entries", () => {
  it("opens the two workspace pages directly", () => {
    expect(ranked("computers")[0]?.run).toEqual({ go: "#/computers" });
    expect(ranked("token usage")[0]?.run).toEqual({ go: "#/usage" });
  });

  it("lists open channels, others' direct messages, each Task once, and Docs", () => {
    expect(items.filter((item) => item.kind === "channel").map((item) => item.label)).toEqual(["#dev", "#devops", "#secret"]);
    expect(items.filter((item) => item.kind === "dm").map((item) => item.label)).toEqual(["@keel", "@alice"]);
    expect(items.filter((item) => item.kind === "task").map((item) => item.id)).toEqual(["task:T-425", "task:T-12"]);
    expect(items.find((item) => item.id === "doc:D-2")).toMatchObject({ detail: "D-2 · pier/guide", run: { go: "#/d/D-2" } });
    expect(items.find((item) => item.id === "task:T-425")).toMatchObject({ detail: "T-425 · in progress", run: { go: "#/t/T-425" } });
    expect(items.find((item) => item.id === `dm:${ALICE}`)).toMatchObject({ detail: "爱丽丝", run: { go: "#/dm/alice" } });
  });

  it("leaves keyboard help out of the list and search results on a touch-only device", () => {
    const touch = paletteItems({ ...sources, showShortcuts: false });
    expect(touch).toEqual(items.filter((item) => item.id !== "action:shortcuts"));
    expect(paletteSections(touch, "help", [])[0]?.items.map((item) => item.id)).not.toContain("action:shortcuts");
  });

  it("keeps each Go to sequence, its palette entry and keyboard help in step", () => {
    const help = SHORTCUT_SECTIONS.find((section) => section.title === "Go to");
    for (const [key, hash] of Object.entries(GO_TO_KEYS)) {
      const item = items.find(({ run }) => "go" in run && run.go === hash);
      const keys = ["G", key.toUpperCase()];
      expect(item?.keys).toEqual(keys);
      expect(help?.items.find((entry) => entry.keys[0]?.[1] === keys[1])?.description).toContain(item!.label);
    }
  });

  it("shows Recent, then Go to and Actions, with nothing typed", () => {
    const sections = paletteSections(items, "", [`channel:${DEV}`, "task:T-425", "task:T-999", `channel:${OLD}`, `dm:${KEEL}`], `channel:${DEV}`);
    expect(sections.map((section) => section.title)).toEqual(["Recent", "Go to", "Actions"]);
    // The place on screen is left out; a Task the lists no longer hold still opens by ref; an archived channel does not.
    expect(sections[0]?.items.map((item) => item.id)).toEqual(["task:T-425", "task:T-999", `dm:${KEEL}`]);
    expect(sections[0]?.items[1]).toMatchObject({ label: "T-999", run: { go: "#/t/T-999" } });
    expect(labels(sections[1]?.items ?? [])).toEqual(["Threads", "Decisions", "Board", "Docs", "Saved", "Search", "Runs", "Scheduled", "Computers", "Token usage", "Day recap", "Manage", "Settings"]);
    expect(sections[1]?.items[0]).toMatchObject({ keys: ["G", "T"], run: { go: "#/threads" } });
    expect(sections[1]?.items[1]).toMatchObject({ keys: ["G", "Q"], run: { go: "#/board?view=decisions" } });
    expect(sections[1]?.items[2]?.keys).toEqual(["G", "B"]);
    for (const alias of ["for me", "queue", "pending", "waiting on you", "for you"]) {
      expect(ranked(alias)[0]?.id).toBe("page:decisions");
    }
    expect(ranked("inbox")[0]).toMatchObject({ keys: ["G", "A"], run: { go: "#/activity" } });
    expect(labels(sections[2]?.items ?? [])).toEqual([
      "New Task",
      "New Doc",
      "Mark all Tasks read",
      "Mark all Docs read",
      "Copy link to this page",
      "Keyboard shortcuts",
    ]);
  });

  it("shows at most a handful of recent places, and no Recent when there are none", () => {
    const many = Array.from({ length: 12 }, (_, index) => `task:T-${index + 1}`);
    expect(paletteSections(items, "", many)[0]?.items).toHaveLength(PALETTE_RECENT_SHOWN);
    expect(paletteSections(items, "", []).map((section) => section.title)).toEqual(["Go to", "Actions"]);
  });
});

describe("ranking a query", () => {
  it("puts a full T-n or D-n first, from the list or bare, and ends with a search", () => {
    expect(ranked("t-425")[0]).toMatchObject({ id: "task:T-425", label: "⌘K 命令面板 + 全局快捷键" });
    expect(ranked("T-9999")[0]).toMatchObject({ id: "task:T-9999", label: "T-9999", run: { go: "#/t/T-9999" } });
    expect(ranked("D-45")[0]).toMatchObject({ id: "doc:D-45", label: "部署手册" });
    expect(ranked("d-77")[0]).toMatchObject({ id: "doc:D-77", run: { go: "#/d/D-77" } });
    expect(ranked("T-9999").at(-1)).toMatchObject({ kind: "search", run: { go: "#/search?q=T-9999" } });
  });

  it("finds a Task by the digits of its ref", () => {
    expect(ranked("425")[0]?.id).toBe("task:T-425");
  });

  it("offers only channels and people that exist, by name or former name", () => {
    expect(labels(ranked("#de")).slice(0, 2)).toEqual(["#dev", "#devops"]);
    expect(ranked("#dev")[0]?.label).toBe("#dev");
    expect(ranked("dev")[0]?.label).toBe("#dev");
    expect(ranked("#engineering")[0]?.label).toBe("#dev");
    expect(ranked("@ke")[0]?.label).toBe("@keel");
    expect(ranked("爱丽丝")[0]?.label).toBe("@alice");
    // Nothing called #nope exists: no made-up entry, only the search.
    expect(ranked("#nope").map((item) => item.kind)).toEqual(["search"]);
    expect(ranked("@gone").map((item) => item.kind)).toEqual(["search"]);
  });

  it("opens a thread under a channel the list holds, and none under a person (T-669)", () => {
    expect(ranked("#dev:12")[0]).toMatchObject({ label: "Thread #dev:12", run: { go: hashForTarget("#dev:12") } });
    expect(ranked("#engineering:3")[0]).toMatchObject({ label: "Thread #dev:3" });
    expect(labels(ranked("@keel:5")).some((label) => label.startsWith("Thread"))).toBe(false);
    expect(ranked("#nope:5").map((item) => item.kind)).toEqual(["search"]);
  });

  it("finds a thread's channel by a former name only when no channel has that name now", () => {
    const bob = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const engineering = "55555555-5555-4555-8555-555555555555";
    const clash = paletteItems({
      ...sources,
      channels: [...sources.channels, { id: engineering, kind: "channel", name: "engineering", target: "#engineering", archived_at: null }],
      actors: [{ id: bob, handle: "bob", kind: "human", display_name: "alice", archived_at: null }, ...sources.actors],
    });
    const first = (query: string): PaletteItem | undefined => paletteSections(clash, query, [])[0]?.items[0];
    expect(first("#engineering:3")).toMatchObject({ label: "Thread #engineering:3" });
  });

  it("puts places opened lately first within a tier, then pages, actions, channels, people, Tasks, Docs", () => {
    expect(labels(ranked("#de")).slice(0, 2)).toEqual(["#dev", "#devops"]);
    expect(labels(ranked("#de", [`channel:${DEVOPS}`])).slice(0, 2)).toEqual(["#devops", "#dev"]);
    expect(labels(ranked("de")).slice(0, 3)).toEqual(["Decisions", "#dev", "#devops"]);
    expect(ranked("doc").map((item) => item.kind).slice(0, 3)).toEqual(["page", "action", "action"]);
  });

  it("finds Chinese titles and ends with a search for the words", () => {
    const found = ranked("部署");
    expect(found[0]?.id).toBe("doc:D-45");
    expect(found.at(-1)).toMatchObject({ label: "Search messages and Docs for “部署”", run: { go: "#/search?q=%E9%83%A8%E7%BD%B2" } });
  });

  it("lists at most the limit before the search entry", () => {
    const crowd = paletteItems({
      ...sources,
      tasks: Array.from({ length: 80 }, (_, index) => ({ ref: `T-${index + 1}`, title: `Task about deploys ${index}`, status: "todo" as const })),
    });
    const list = paletteSections(crowd, "deploys", [])[0]?.items ?? [];
    expect(list).toHaveLength(PALETTE_RESULT_LIMIT + 1);
    expect(list.at(-1)?.kind).toBe("search");
  });
});
