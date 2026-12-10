import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import type { ConversationKind, InboxEntry, InboxResponse } from "@pier/shared/protocol";
import { describe, expect, it } from "vitest";

import {
  applyBeaconFavicon,
  BEACON_FAVICON_COLORS,
  beaconFaviconDataUrl,
  buildBeaconFaviconSvg,
  COVE_PIER_PATH,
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
  it("keeps SVG geometry in lockstep with public/favicon.svg across all three states", () => {
    const staticSvg = readFileSync(fileURLToPath(new URL("../../public/favicon.svg", import.meta.url)), "utf8");
    expect(staticSvg).toContain(`d="${COVE_PIER_PATH}"`);
    expect(staticSvg).toContain('<rect width="32" height="32" rx="7" fill="#1b2029"/>');
    expect(staticSvg).toContain('transform="translate(4 4)"');

    const quietSvg = buildBeaconFaviconSvg("quiet");
    const workingSvg = buildBeaconFaviconSvg("working");
    const attentionSvg = buildBeaconFaviconSvg("attention");

    for (const svg of [quietSvg, workingSvg, attentionSvg]) {
      expect(svg).toContain('viewBox="0 0 32 32"');
      expect(svg).toContain('<rect width="32" height="32" rx="7" fill="#1b2029"/>');
      expect(svg).toContain('transform="translate(4 4)"');
      expect(svg).toContain(`d="${COVE_PIER_PATH}"`);
      expect(svg).toContain('fill="#f6f3ee"');
      expect(svg).not.toContain("clipPath");
      expect(svg).not.toContain(" id=");
    }

    expect(quietSvg).toContain(`<circle cx="16.2" cy="6.22" r="2.45" fill="${BEACON_FAVICON_COLORS.quiet}"/>`);
    expect(quietSvg).not.toContain('r="4.2"');

    expect(workingSvg).toContain(`<circle cx="16.2" cy="6.22" r="2.45" fill="${BEACON_FAVICON_COLORS.working}"/>`);
    expect(workingSvg).not.toContain('r="4.2"');

    expect(attentionSvg).toContain('<circle cx="16.2" cy="6.22" r="2.45" fill="#e8562a"/>');
    expect(attentionSvg).toContain('<circle cx="16.2" cy="6.22" r="4.2" fill="none" stroke="#e8562a"');
    expect(attentionSvg.indexOf('r="4.2"')).toBeLessThan(attentionSvg.indexOf(COVE_PIER_PATH));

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

    // Unread direct mention overrides active runs.
    expect(
      deriveBeaconFaviconState({
        inbox: { ...routineInbox, entries: [entry("channel", { unread: 1, mentioned: true })] },
        runs: [{ status: "running" }],
      }),
    ).toBe("attention");

    // Unread mention in a followed thread beyond the entries slice triggers attention.
    expect(
      deriveBeaconFaviconState({
        inbox: { ...routineInbox, threads: { unread: 1, unread_capped: false, mentioned: true } },
        runs: [],
      }),
    ).toBe("attention");

    // Unread DM triggers attention even without an explicit `@mention`.
    expect(
      deriveBeaconFaviconState({
        inbox: { ...routineInbox, entries: [entry("dm", { unread: 1, mentioned: false })] },
        runs: [],
      }),
    ).toBe("attention");

    // Unread DM thread (`@max:12`) triggers attention just like a DM main-stream reply, even without `@mention`.
    expect(
      deriveBeaconFaviconState({
        inbox: {
          ...routineInbox,
          entries: [
            {
              conversation: { id: "dm-thread-1", kind: "thread", name: null, target: "@max:12" },
              unread: 1,
              unread_capped: false,
              mentioned: false,
              last_chat_at: "2026-12-09T12:00:00.000Z",
            },
          ],
        },
        runs: [{ status: "running" }],
      }),
    ).toBe("attention");

    // A `Waiting on me` Task (from inbox board summary or direct waiting-on-me query) triggers attention.
    expect(
      deriveBeaconFaviconState({
        inbox: { ...routineInbox, board: { needs_me: 1, needs_me_capped: false, has_unread: true } },
        runs: [],
      }),
    ).toBe("attention");
    expect(
      deriveBeaconFaviconState({
        inbox: routineInbox,
        runs: [],
        waitingOnMeTasks: [{ status: "waiting", waiting_on: "approval" }],
      }),
    ).toBe("attention");
    expect(
      deriveBeaconFaviconState({
        inbox: routineInbox,
        runs: [],
        waitingOnMeTasks: [{ status: "waiting", waiting_on: "external" }],
      }),
    ).toBe("quiet");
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
