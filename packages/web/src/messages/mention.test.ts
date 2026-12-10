import { describe, expect, it } from "vitest";

import type { ActorDto, MentionableActorDto } from "@pier/shared/protocol";

import {
  buildMentionSections,
  channelMentionNotice,
  formatHandleList,
  insertMention,
  matchActors,
  mentionAt,
  mentionedHandles,
  mentionRowBadge,
} from "./mention.ts";

const at = (withCaret: string) => {
  const caret = withCaret.indexOf("|");
  return mentionAt(withCaret.replace("|", ""), caret);
};

describe("mentionAt", () => {
  it("finds the mention the caret ends", () => {
    expect(at("@|")).toEqual({ start: 0, query: "" });
    expect(at("hi @ti|")).toEqual({ start: 3, query: "ti" });
    expect(at("hi @ti| there")).toEqual({ start: 3, query: "ti" });
    expect(at("line\n@k|")).toEqual({ start: 5, query: "k" });
  });

  it("counts where the server counts: after CJK text or punctuation, not inside an address", () => {
    expect(at("请@ti|")).toEqual({ start: 1, query: "ti" });
    expect(at("(@ti|")).toEqual({ start: 1, query: "ti" });
    expect(at("「@ti|")).toEqual({ start: 1, query: "ti" });
    expect(at("mail a@b|")).toBeUndefined();
    expect(at("x.@b|")).toBeUndefined();
    expect(at("@@b|")).toBeUndefined();
    expect(at("me-@b|")).toBeUndefined();
  });

  it("is nothing away from a mention, past a space, or with a range selected", () => {
    expect(at("hello|")).toBeUndefined();
    expect(at("@tibo |")).toBeUndefined();
    expect(at("@_x|")).toBeUndefined();
    expect(at(`@${"a".repeat(33)}|`)).toBeUndefined();
    expect(mentionAt("@ti", 3, 1)).toBeUndefined();
  });
});

describe("matchActors", () => {
  const actors = [
    { handle: "tibo", display_name: "Tibo" },
    { handle: "marlow", display_name: "Ann Tam" },
    { handle: "pick", display_name: "pick" },
    { handle: "keel", display_name: "Tim Keel" },
  ];
  const handles = (query: string, limit?: number) => matchActors(actors, query, limit).map((actor) => actor.handle);

  it("puts handle matches first, then display names, each alphabetical, ignoring case", () => {
    expect(handles("")).toEqual(["keel", "marlow", "pick", "tibo"]);
    expect(handles("T")).toEqual(["tibo", "keel", "marlow"]);
    expect(handles("ti")).toEqual(["tibo", "keel"]);
    expect(handles("x")).toEqual([]);
    expect(handles("", 2)).toEqual(["keel", "marlow"]);
  });

  it("puts joined channel members ahead of outsiders when in_channel is explicit, while keeping plain lists unchanged", () => {
    const channelActors = [
      { handle: "tibo", display_name: "Tibo", in_channel: false },
      { handle: "v50", display_name: "Tibo Helper", in_channel: true },
      { handle: "pick", display_name: "pick", in_channel: true },
      { handle: "keel", display_name: "Tim Keel", in_channel: false },
    ];
    expect(matchActors(channelActors, "").map((actor) => actor.handle)).toEqual(["pick", "v50", "keel", "tibo"]);
    // Within joined first (name match `v50`), then outsiders (`tibo` handle prefix, `keel` name prefix).
    expect(matchActors(channelActors, "ti").map((actor) => actor.handle)).toEqual(["v50", "tibo", "keel"]);

    // When `in_channel` is omitted (e.g. an unjoined non-owner in a public channel), candidate order reveals nothing.
    const redacted = channelActors.map(({ handle, display_name }) => ({ handle, display_name }));
    expect(matchActors(redacted, "ti").map((actor) => actor.handle)).toEqual(["tibo", "keel", "v50"]);
  });

  it("keeps outsiders reachable past 20 matching channel members by default", () => {
    const twentyMembers = Array.from({ length: 20 }, (_, i) => ({
      handle: `member-${String(i + 1).padStart(2, "0")}`,
      display_name: `Member ${i + 1}`,
      in_channel: true,
    }));
    const outsider = { handle: "outsider", display_name: "Outsider", in_channel: false };
    const matched = matchActors([outsider, ...twentyMembers], "");
    expect(matched).toHaveLength(21);
    expect(matched.at(-1)?.handle).toBe("outsider");
  });
});

describe("buildMentionSections and mentionRowBadge", () => {
  it("keeps flat lists without headings or badges in DMs, Tasks, Docs, redacted lists, and all-member matches", () => {
    const plain = [makeActor("pick"), makeActor("tibo")];
    expect(buildMentionSections(plain)).toEqual([
      {
        key: "joined",
        heading: undefined,
        divided: false,
        options: [
          { actor: plain[0], index: 0, outside: false, badge: undefined },
          { actor: plain[1], index: 1, outside: false, badge: undefined },
        ],
      },
    ]);

    const allJoined = [
      makeActor("pick", "agent", { in_channel: true, joins_on_mention: false }),
      makeActor("tibo", "agent", { in_channel: true, joins_on_mention: false }),
    ];
    expect(buildMentionSections(allJoined, { target: "#dev", kind: "channel" })).toEqual([
      {
        key: "joined",
        heading: undefined,
        divided: false,
        options: [
          { actor: allJoined[0], index: 0, outside: false, badge: undefined },
          { actor: allJoined[1], index: 1, outside: false, badge: undefined },
        ],
      },
    ]);
    expect(buildMentionSections([])).toEqual([]);
  });

  it("groups outsiders under 'Not in #channel' and states the join side effect only on rows that trigger it", () => {
    const pick = makeActor("pick", "agent", { in_channel: true, joins_on_mention: false });
    const v50 = makeActor("v50", "agent", { in_channel: false, joins_on_mention: true });
    const passive = makeActor("sam", "agent", { in_channel: false, joins_on_mention: false });

    const publicSections = buildMentionSections([pick, v50, passive], { target: "#dev", kind: "channel" });
    expect(publicSections).toEqual([
      {
        key: "joined",
        heading: "In #dev",
        divided: false,
        options: [{ actor: pick, index: 0, outside: false, badge: undefined }],
      },
      {
        key: "outside",
        heading: "Not in #dev",
        divided: true,
        options: [
          { actor: v50, index: 1, outside: true, badge: { tone: "amber", text: "+ Adds to channel" } },
          { actor: passive, index: 2, outside: true, badge: { tone: "neutral", text: "Not in channel" } },
        ],
      },
    ]);

    // When a query matches only outsiders, the 'Not in #channel' heading still frames them without a top divider.
    const outsideOnly = buildMentionSections([v50], { target: "#secret", kind: "private" });
    expect(outsideOnly).toEqual([
      {
        key: "outside",
        heading: "Not in #secret",
        divided: false,
        options: [{ actor: v50, index: 0, outside: true, badge: { tone: "amber", text: "+ Adds · full history" } }],
      },
    ]);

    expect(mentionRowBadge({ in_channel: true, joins_on_mention: false }, "channel")).toBeUndefined();
    expect(mentionRowBadge({ in_channel: false, joins_on_mention: true }, "channel")).toEqual({
      tone: "amber",
      text: "+ Adds to channel",
    });
    expect(mentionRowBadge({ in_channel: false, joins_on_mention: true }, "private")).toEqual({
      tone: "amber",
      text: "+ Adds · full history",
    });
    expect(mentionRowBadge({ in_channel: false, joins_on_mention: false }, "channel")).toEqual({
      tone: "neutral",
      text: "Not in channel",
    });
  });
});

describe("insertMention", () => {
  it("replaces the query with the handle and a space, and puts the caret after them", () => {
    expect(insertMention("hi @ti", { start: 3, query: "ti" }, "tibo")).toEqual({ text: "hi @tibo ", caret: 9 });
    expect(insertMention("@", { start: 0, query: "" }, "pick")).toEqual({ text: "@pick ", caret: 6 });
  });

  it("keeps the rest of the sentence when the caret is mid-text", () => {
    const text = "ask @ti about it";
    const done = insertMention(text, { start: 4, query: "ti" }, "tibo");
    expect(done).toEqual({ text: "ask @tibo about it", caret: 10 });
    expect(done.text.slice(done.caret)).toBe("about it");

    const glued = insertMention("请@ti看一下", { start: 1, query: "ti" }, "tibo");
    expect(glued).toEqual({ text: "请@tibo 看一下", caret: 7 });
  });

  it("replaces the rest of a handle the caret was inside", () => {
    expect(insertMention("@tixyz rest", { start: 0, query: "ti" }, "tibo")).toEqual({ text: "@tibo rest", caret: 6 });
  });
});

describe("mentionedHandles and formatHandleList", () => {
  it("extracts lower-cased deduplicated mentions with the same boundaries as the server", () => {
    expect(mentionedHandles("Hi @V50, 请@tibo 看一下 (@v50) and mail a@b.com or @@bad or @_no")).toEqual(["v50", "tibo"]);
    expect(mentionedHandles("no mentions here")).toEqual([]);
  });

  it("formats one, two, or more handles cleanly in prose", () => {
    expect(formatHandleList(["v50"])).toBe("@v50");
    expect(formatHandleList(["keel", "v50"])).toBe("@keel and @v50");
    expect(formatHandleList(["keel", "max", "v50"])).toBe("@keel, @max, and @v50");
  });
});

function makeActor(
  handle: string,
  kind: "human" | "agent" = "agent",
  flags: Pick<MentionableActorDto, "in_channel" | "joins_on_mention"> = {},
): MentionableActorDto {
  return {
    id: `id-${handle}`,
    handle,
    kind,
    display_name: handle,
    description: null,
    runtime: kind === "agent" ? "claude-code" : null,
    ...flags,
  };
}

describe("channelMentionNotice", () => {
  const allActors: ActorDto[] = [
    makeActor("marlow", "human"),
    makeActor("keel", "human"),
    makeActor("pick", "agent"),
    makeActor("v50", "agent"),
    makeActor("max", "agent"),
  ];

  it("names outsiders who will be added in a public channel for a member or owner", () => {
    const channelActors = [
      makeActor("marlow", "human", { in_channel: true, joins_on_mention: false }),
      makeActor("pick", "agent", { in_channel: true, joins_on_mention: false }),
      makeActor("v50", "agent", { in_channel: false, joins_on_mention: true }),
      makeActor("max", "agent", { in_channel: false, joins_on_mention: true }),
    ];
    const ctx = {
      channelTarget: "#dev",
      channelKind: "channel" as const,
      myHandle: "marlow",
      myKind: "human" as const,
      channelActors,
      allActors,
    };

    expect(channelMentionNotice(mentionedHandles("hello @pick and @marlow"), ctx)).toBeUndefined();
    expect(channelMentionNotice(mentionedHandles("hello @v50"), ctx)).toEqual({
      tone: "amber",
      text: "Sending this adds @v50 to #dev.",
    });
    expect(channelMentionNotice(mentionedHandles("hello @v50 and @max"), ctx)).toEqual({
      tone: "amber",
      text: "Sending this adds @v50 and @max to #dev.",
    });
    // A handle in code or a quote is no mention, so sending puts nobody in the channel (T-79).
    expect(channelMentionNotice(mentionedHandles("run `pier watch '#dev' @v50`\n\n> @max said so"), ctx)).toBeUndefined();
    // Still loading `actors?target=#dev`: say nothing until explicit membership arrives.
    expect(channelMentionNotice(mentionedHandles("hello @v50"), { ...ctx, channelActors: undefined })).toBeUndefined();
  });

  it("shows a conditional notice without leaking membership when an unjoined non-owner writes in a public channel", () => {
    const redactedActors = allActors.map((each) => ({ ...each }));
    const ctx = {
      channelTarget: "#dev",
      channelKind: "channel" as const,
      myHandle: "keel",
      myKind: "human" as const,
      channelActors: redactedActors,
      allActors,
    };

    // Identical wording whether the mentioned actor is joined (`@pick`) or not (`@v50`).
    expect(channelMentionNotice(mentionedHandles("hi @pick"), ctx)).toEqual({
      tone: "amber",
      text: "Sending adds anyone you mention who hasn't joined #dev yet.",
    });
    expect(channelMentionNotice(mentionedHandles("hi @v50"), ctx)).toEqual({
      tone: "amber",
      text: "Sending adds anyone you mention who hasn't joined #dev yet.",
    });
    // Self-mentions, email addresses, and unknown handles show nothing.
    expect(channelMentionNotice(mentionedHandles("hi @keel and test@example.com and @nobody"), ctx)).toBeUndefined();
  });

  it("warns an owner in a private channel that added outsiders can read its full history", () => {
    const ownerPrivateActors = [
      makeActor("marlow", "human", { in_channel: true, joins_on_mention: false }),
      makeActor("keel", "human", { in_channel: true, joins_on_mention: false }),
      makeActor("v50", "agent", { in_channel: false, joins_on_mention: true }),
    ];
    const ctx = {
      channelTarget: "#secret",
      channelKind: "private" as const,
      myHandle: "marlow",
      myKind: "human" as const,
      channelActors: ownerPrivateActors,
      allActors,
    };

    expect(channelMentionNotice(mentionedHandles("hi @keel"), ctx)).toBeUndefined();
    expect(channelMentionNotice(mentionedHandles("hi @v50"), ctx)).toEqual({
      tone: "amber",
      text: "Sending this adds @v50 to #secret, where they can read its full history.",
    });
  });

  it("tells a non-owner member in a private channel when a mentioned person or agent is outside it", () => {
    // For a non-owner in a private channel, `GET /api/actors?target=#secret` lists only current members.
    const memberPrivateActors = [
      makeActor("marlow", "human", { in_channel: true, joins_on_mention: false }),
      makeActor("keel", "human", { in_channel: true, joins_on_mention: false }),
    ];
    const ctx = {
      channelTarget: "#secret",
      channelKind: "private" as const,
      myHandle: "keel",
      myKind: "human" as const,
      channelActors: memberPrivateActors,
      allActors,
    };

    expect(channelMentionNotice(mentionedHandles("hi @marlow"), ctx)).toBeUndefined();
    expect(channelMentionNotice(mentionedHandles("hi @v50"), ctx)).toEqual({
      tone: "amber",
      text: "@v50 is not in #secret and will not see this message.",
    });
    expect(channelMentionNotice(mentionedHandles("hi @v50 and @max"), ctx)).toEqual({
      tone: "amber",
      text: "@v50 and @max are not in #secret and will not see this message.",
    });
    // Non-existent handles are ignored rather than falsely named.
    expect(channelMentionNotice(mentionedHandles("hi @ghost"), ctx)).toBeUndefined();
  });
});
