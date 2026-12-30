import catSvg from "@pier/design/cat.svg?raw";
import { SOMEDAY, type ConversationKind, type InboxEntry, type InboxRequest, type InboxResponse } from "@pier/shared/protocol";
import { describe, expect, it } from "vitest";

import {
  applyBeaconFavicon,
  BEACON_FAVICON_COLORS,
  beaconFaviconDataUrl,
  buildBeaconFaviconSvg,
  deriveBeaconFaviconState,
  restoreStaticFavicon,
  STATIC_FAVICON_HREF,
  type FaviconDocumentLike,
  type FaviconLinkLike,
} from "./beaconFavicon.ts";

function entry(
  kind: ConversationKind,
  overrides: Partial<Pick<InboxEntry, "unread" | "unread_capped" | "mentioned">> = {},
): InboxEntry {
  return {
    conversation: { id: `${kind}-1`, kind, name: kind, target: kind === "dm" ? "@max" : `#${kind}` },
    unread: overrides.unread ?? 1,
    unread_capped: overrides.unread_capped ?? false,
    mentioned: overrides.mentioned ?? false,
    last_chat_at: "2026-12-09T12:00:00.000Z",
  };
}

function needing(kind: ConversationKind): InboxEntry {
  return { ...entry(kind), needs_me: true, needs_me_message: { sender_handle: "keel", kind: "chat", text: "@ada look", seq: 3, created_at: "2026-12-09T12:00:00.000Z" } };
}

function request(laterUntil?: string): InboxRequest {
  return {
    message: { id: "m1", conversation_id: "thread-1" } as InboxRequest["message"], target: "#general:2",
    ...(laterUntil === undefined ? {} : { later_until: laterUntil }),
  };
}

function createFakeDoc(initialHref?: string): {
  readonly doc: FaviconDocumentLike;
  readonly getLink: () => FaviconLinkLike | null;
  readonly getHref: () => string | null;
  readonly getType: () => string | null;
  readonly getWriteCount: () => number;
} {
  let link: FaviconLinkLike | null = null;
  let writeCount = 0;

  const makeLink = (initialAttrs: Record<string, string>): FaviconLinkLike => {
    const attrs = new Map<string, string>(Object.entries(initialAttrs));
    return {
      getAttribute: (name) => attrs.get(name) ?? null,
      setAttribute: (name, value) => {
        if (name === "href") writeCount += 1;
        attrs.set(name, value);
      },
    };
  };

  if (initialHref !== undefined) {
    link = makeLink({ rel: "icon", type: "image/svg+xml", href: initialHref });
  }

  const doc: FaviconDocumentLike = {
    head: {
      appendChild(node) {
        link = node;
        return node;
      },
    },
    querySelector(selectors) {
      return selectors === 'link[rel="icon"]' ? link : null;
    },
    createElement() {
      return makeLink({});
    },
  };

  return {
    doc,
    getLink: () => link,
    getHref: () => link?.getAttribute("href") ?? null,
    getType: () => link?.getAttribute("type") ?? null,
    getWriteCount: () => writeCount,
  };
}

describe("dynamic beacon favicon", () => {
  it("draws the cat of the header and tells the three states apart by the size, shape and color of its dot", () => {
    const quietSvg = buildBeaconFaviconSvg("quiet");
    const workingSvg = buildBeaconFaviconSvg("working");
    const attentionSvg = buildBeaconFaviconSvg("attention");

    for (const svg of [quietSvg, workingSvg, attentionSvg]) {
      expect(svg).toMatch(/^<svg [^>]*viewBox="0 0 16 16" shape-rendering="crispEdges"><path /);
      for (const [, path] of catSvg.matchAll(/ d="([^"]+)"/g)) expect(svg).toContain(` d="${path}"`);
      // The dark colors are for the page's own dark scheme. On a dark tab strip they would lose more of the outline.
      expect(svg).not.toContain("<style>");
    }

    expect(quietSvg).toContain(`<path fill="${BEACON_FAVICON_COLORS.quiet}" d="M1 1H3V3H1Z"/></svg>`);
    expect(workingSvg).toContain(`<path fill="${BEACON_FAVICON_COLORS.working}" d="M1 0H3V1H4V3H3V4H1V3H0V1H1Z"/></svg>`);
    expect(attentionSvg).toContain(`<path fill="${BEACON_FAVICON_COLORS.attention}" d="M0 0H4V4H0Z"/></svg>`);

    const urls = new Set([
      beaconFaviconDataUrl("quiet"),
      beaconFaviconDataUrl("working"),
      beaconFaviconDataUrl("attention"),
    ]);
    expect(urls.size).toBe(3);
    for (const url of urls) {
      expect(url.startsWith("data:image/svg+xml,")).toBe(true);
    }
  });

  it("prioritizes attention over active runs and ignores routine unread chatter and idle runs", () => {
    const routineInbox: InboxResponse = {
      entries: [entry("channel", { unread: 4, mentioned: false }), entry("thread", { unread: 2, mentioned: false })],
      board: { needs_me: 0, needs_me_capped: false, has_unread: true },
      docs: { needs_me: 0, needs_me_capped: false, has_unread: true },
      threads: { unread: 2, unread_capped: false, mentioned: false },
    };

    expect(deriveBeaconFaviconState({ inbox: routineInbox, runs: [{ status: "idle" }] })).toBe("quiet");
    expect(deriveBeaconFaviconState({ inbox: routineInbox, runs: [{ status: "running" }] })).toBe("working");
    expect(deriveBeaconFaviconState({ inbox: routineInbox, runs: [{ status: "starting" }] })).toBe("working");

    // What waits on the reader, as the title counts it (T-1186), overrides active runs: a mention or a DM that needs them.
    expect(deriveBeaconFaviconState({ inbox: { ...routineInbox, entries: [needing("channel")] }, runs: [{ status: "running" }] })).toBe("attention");
    expect(deriveBeaconFaviconState({ inbox: { ...routineInbox, entries: [needing("dm")] }, runs: [] })).toBe("attention");
    // A request in a message, read or not, until decided; not while put off.
    expect(deriveBeaconFaviconState({ inbox: { ...routineInbox, requests: [request()] }, runs: [] })).toBe("attention");
    expect(deriveBeaconFaviconState({ inbox: { ...routineInbox, requests: [request("2026-12-10T12:00:00.000Z")] }, runs: [] })).toBe("quiet");
    expect(deriveBeaconFaviconState({ inbox: { ...routineInbox, requests: [request(SOMEDAY)] }, runs: [] })).toBe("quiet");
    // A Task waiting on the reader, from the server's summary; capped counts too.
    expect(deriveBeaconFaviconState({ inbox: { ...routineInbox, board: { needs_me: 1, needs_me_capped: false, has_unread: true } }, runs: [] })).toBe("attention");
    expect(deriveBeaconFaviconState({ inbox: { ...routineInbox, docs: { needs_me: 99, needs_me_capped: true, has_unread: true } }, runs: [] })).toBe("attention");

    // Unread mentions and DMs that no longer need the reader (put off, or nothing new for them) are routine.
    expect(deriveBeaconFaviconState({ inbox: { ...routineInbox, entries: [entry("dm"), entry("channel", { mentioned: true })] }, runs: [] })).toBe("quiet");
    expect(
      deriveBeaconFaviconState({ inbox: { ...routineInbox, entries: [{ ...needing("dm"), later_until: "2026-12-10T12:00:00.000Z" }] }, runs: [] }),
    ).toBe("quiet");
    // The inbox's summary decides once loaded: the Task list is only for before it.
    const waits = [{ status: "waiting", waiting_on: "approval", waiting_later_until: null }] as const;
    expect(deriveBeaconFaviconState({ inbox: routineInbox, runs: [], waitingOnMeTasks: waits })).toBe("quiet");
    expect(deriveBeaconFaviconState({ inbox: undefined, runs: [], waitingOnMeTasks: waits })).toBe("attention");
    expect(
      deriveBeaconFaviconState({ inbox: undefined, runs: [], waitingOnMeTasks: [{ ...waits[0], waiting_later_until: "2026-12-10T12:00:00.000Z" }] }),
    ).toBe("quiet");
    expect(deriveBeaconFaviconState({ inbox: undefined, runs: [], waitingOnMeTasks: [{ ...waits[0], waiting_later_until: SOMEDAY }] })).toBe("quiet");
    expect(deriveBeaconFaviconState({ inbox: undefined, runs: [], waitingOnMeTasks: [{ status: "waiting", waiting_on: "external" }] })).toBe("quiet");
  });

  it("updates <link rel=icon> without redundant writes and restores /favicon.svg cleanly", () => {
    const fake = createFakeDoc(STATIC_FAVICON_HREF);

    applyBeaconFavicon(fake.doc, "working");
    expect(fake.getType()).toBe("image/svg+xml");
    expect(fake.getHref()).toBe(beaconFaviconDataUrl("working"));
    expect(fake.getWriteCount()).toBe(1);

    // Repeating the same state does not rewrite href.
    applyBeaconFavicon(fake.doc, "working");
    expect(fake.getWriteCount()).toBe(1);

    applyBeaconFavicon(fake.doc, "attention");
    expect(fake.getHref()).toBe(beaconFaviconDataUrl("attention"));
    expect(fake.getWriteCount()).toBe(2);

    restoreStaticFavicon(fake.doc);
    expect(fake.getHref()).toBe(STATIC_FAVICON_HREF);
    expect(fake.getWriteCount()).toBe(3);

    // Restoring again is a no-op.
    restoreStaticFavicon(fake.doc);
    expect(fake.getWriteCount()).toBe(3);

    // Creates <link rel="icon"> if absent when applying dynamic state.
    const empty = createFakeDoc();
    restoreStaticFavicon(empty.doc);
    expect(empty.getLink()).toBeNull();
    applyBeaconFavicon(empty.doc, "quiet");
    expect(empty.getLink()?.getAttribute("rel")).toBe("icon");
    expect(empty.getHref()).toBe(beaconFaviconDataUrl("quiet"));
  });
});
