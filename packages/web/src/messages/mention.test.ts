import { describe, expect, it } from "vitest";

import type { ActorDto, MentionableActorDto } from "@pier/shared/protocol";

import {
  buildMentionSections,
  channelCompletionName,
  archivedMentionNotice,
  channelMentionNotice,
  completionAt,
  everyoneOption,
  formatHandleList,
  insertCompletion,
  matchActors,
  matchChannels,
  mentionedHandles,
  mentionRowBadge,
  offlineAgents,
} from "./mention.ts";

const at = (withCaret: string) => {
  const caret = withCaret.indexOf("|");
  return completionAt(withCaret.replace("|", ""), caret);
};

describe("completionAt", () => {
  it("finds the @ mention the caret ends", () => {
    expect(at("@|")).toEqual({ kind: "mention", start: 0, query: "" });
    expect(at("hi @ti|")).toEqual({ kind: "mention", start: 3, query: "ti" });
    expect(at("hi @ti| there")).toEqual({ kind: "mention", start: 3, query: "ti" });
    expect(at("line\n@k|")).toEqual({ kind: "mention", start: 5, query: "k" });
  });

  it("keeps @ boundaries matching the server: after CJK text or punctuation, not inside an address", () => {
    expect(at("请@ti|")).toEqual({ kind: "mention", start: 1, query: "ti" });
    expect(at("(@ti|")).toEqual({ kind: "mention", start: 1, query: "ti" });
    expect(at("「@ti|")).toEqual({ kind: "mention", start: 1, query: "ti" });
    expect(at("mail a@b|")).toBeUndefined();
    expect(at("x.@b|")).toBeUndefined();
    expect(at("@@b|")).toBeUndefined();
    expect(at("me-@b|")).toBeUndefined();
  });

  it("finds # channel queries at line start, after whitespace, or after prose punctuation", () => {
    expect(at("#|")).toEqual({ kind: "channel", start: 0, query: "" });
    expect(at("#dev|")).toEqual({ kind: "channel", start: 0, query: "dev" });
    expect(at("#Dev|")).toEqual({ kind: "channel", start: 0, query: "Dev" });
    expect(at("#123|")).toEqual({ kind: "channel", start: 0, query: "123" });
    expect(at("line\n#|")).toEqual({ kind: "channel", start: 5, query: "" });
    expect(at("line\n#de|")).toEqual({ kind: "channel", start: 5, query: "de" });
    expect(at("hi #de|")).toEqual({ kind: "channel", start: 3, query: "de" });
    expect(at("hi #| there")).toEqual({ kind: "channel", start: 3, query: "" });
    expect(at("见：#dev|")).toEqual({ kind: "channel", start: 2, query: "dev" });
    expect(at("见，#dev|")).toEqual({ kind: "channel", start: 2, query: "dev" });
    expect(at("（#dev|")).toEqual({ kind: "channel", start: 1, query: "dev" });
    expect(at("「#dev|")).toEqual({ kind: "channel", start: 1, query: "dev" });
    expect(at("(#dev|")).toEqual({ kind: "channel", start: 1, query: "dev" });
    expect(at("[#dev|")).toEqual({ kind: "channel", start: 1, query: "dev" });
    expect(at(",#dev|")).toEqual({ kind: "channel", start: 1, query: "dev" });
    expect(at("see\t#ops-2|")).toEqual({ kind: "channel", start: 4, query: "ops-2" });
  });

  it("ignores # in headings, glued to CJK/words/Task/Doc refs, or inside URLs and code", () => {
    expect(at("# |")).toBeUndefined();
    expect(at("# 标题|")).toBeUndefined();
    expect(at("#| 标题")).toBeUndefined();
    expect(at("line\n#| 标题")).toBeUndefined();
    expect(at("  #| Heading")).toBeUndefined();
    expect(at("##|")).toBeUndefined();
    expect(at("###|")).toBeUndefined();
    expect(at("##dev|")).toBeUndefined();
    expect(at("见#dev|")).toBeUndefined();
    expect(at("hello#dev|")).toBeUndefined();
    expect(at("T-12#dev|")).toBeUndefined();
    expect(at("D-4#dev|")).toBeUndefined();
    expect(at("https://example.com/#dev|")).toBeUndefined();
    expect(at("/docs/#dev|")).toBeUndefined();
    expect(at("file.ts#L12|")).toBeUndefined();
    expect(at("foo.#dev|")).toBeUndefined();
    expect(at("?ch=#dev|")).toBeUndefined();
    expect(at("https://example.com/?#dev|")).toBeUndefined();
    expect(at("a&#dev|")).toBeUndefined();
    expect(at("foo:#dev|")).toBeUndefined();
    expect(at("@#dev|")).toBeUndefined();
    expect(at("a_#dev|")).toBeUndefined();
    expect(at("a-#dev|")).toBeUndefined();
    expect(at("\\#dev|")).toBeUndefined();
    expect(at("`#dev|")).toBeUndefined();
    expect(at("`echo #dev|")).toBeUndefined();
    expect(at("`echo #dev|`")).toBeUndefined();
    expect(at("``echo ` #dev|``")).toBeUndefined();
    expect(at("```sh\necho #dev|")).toBeUndefined();
    expect(at("```sh\necho #dev|\n```")).toBeUndefined();
    expect(at("~~~bash\n#dev|")).toBeUndefined();
    expect(at("````md\n```\necho #dev|")).toBeUndefined();
  });

  it("resumes # channel completion after closed inline code, closed fences, blank lines, or escaped backticks", () => {
    expect(at("run `echo hi` in #dev|")).toEqual({ kind: "channel", start: 17, query: "dev" });
    expect(at("``a ` b`` #dev|")).toEqual({ kind: "channel", start: 10, query: "dev" });
    expect(at("`foo\\` #dev|")).toEqual({ kind: "channel", start: 7, query: "dev" });
    expect(at("```sh\necho hi\n```\nsee #dev|")).toEqual({ kind: "channel", start: 22, query: "dev" });
    expect(at("~~~sh\necho hi\n~~~\nsee #dev|")).toEqual({ kind: "channel", start: 22, query: "dev" });
    expect(at("```inline```\nsee #dev|")).toEqual({ kind: "channel", start: 17, query: "dev" });
    expect(at("stray ` typo\n\nsee #dev|")).toEqual({ kind: "channel", start: 18, query: "dev" });
    expect(at("escaped \\` tick #dev|")).toEqual({ kind: "channel", start: 16, query: "dev" });
  });

  it("is nothing away from a completion, past a space, with invalid prefixes/length, or with a range selected", () => {
    expect(at("hello|")).toBeUndefined();
    expect(at("@tibo |")).toBeUndefined();
    expect(at("#dev |")).toBeUndefined();
    expect(at("@_x|")).toBeUndefined();
    expect(at("#_x|")).toBeUndefined();
    expect(at("#-x|")).toBeUndefined();
    expect(at(`@${"a".repeat(33)}|`)).toBeUndefined();
    expect(at(`#${"a".repeat(33)}|`)).toBeUndefined();
    expect(completionAt("@ti", 3, 1)).toBeUndefined();
    expect(completionAt("#dev", 4, 1)).toBeUndefined();
  });
});

describe("offlineAgents", () => {
  it("marks only agents assigned to computers known to be disconnected", () => {
    const paused = { online: true, accepts_work: false, agents: ["ada"] };
    expect(offlineAgents([paused, { online: false, agents: ["keel", "birch"] }])).toEqual(new Set(["keel", "birch"]));
    expect(offlineAgents(undefined).size).toBe(0);
    expect(offlineAgents([]).size).toBe(0);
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

describe("matchChannels and channelCompletionName", () => {
  const channels = [
    { kind: "channel" as const, name: "dev", target: "#dev", member: false },
    { kind: "channel" as const, name: "general", target: "#general", member: true },
    { kind: "private" as const, name: "pier-dev", target: "#pier-dev", member: true },
    { kind: "channel" as const, name: "123", target: "#123", member: false },
    { kind: "channel" as const, name: "alpha-123", target: "#alpha-123", member: true },
    { kind: "channel" as const, name: "old-ops", target: "00000000-0000-0000-0000-000000000001", member: true, archived_at: "2026-12-09T00:00:00Z" },
    { kind: "channel" as const, name: null, target: "#fallback", member: false },
  ];
  const names = (query: string, limit?: number) =>
    matchChannels(channels, query, limit).map((entry) => channelCompletionName(entry));

  it("ranks joined channels ahead of unjoined ones, prefix ahead of substring, alphabetical, ignoring case", () => {
    expect(names("")).toEqual(["alpha-123", "general", "pier-dev", "123", "dev", "fallback"]);
    // Joined substring (`pier-dev`) still ranks ahead of unjoined prefix (`dev`).
    expect(names("dev")).toEqual(["pier-dev", "dev"]);
    expect(names("DEV")).toEqual(["pier-dev", "dev"]);
    // Pure numeric visible channel names remain completable.
    expect(names("123")).toEqual(["alpha-123", "123"]);
    expect(names("fall")).toEqual(["fallback"]);
    expect(names("missing")).toEqual([]);
    expect(names("", 2)).toEqual(["alpha-123", "general"]);
  });

  it("ranks prefix matches ahead of substring matches within the same membership group", () => {
    const joined = [
      { kind: "channel" as const, name: "pier-dev", target: "#pier-dev", member: true },
      { kind: "channel" as const, name: "dev-ops", target: "#dev-ops", member: true },
      { kind: "channel" as const, name: "dev", target: "#dev", member: true },
    ];
    expect(matchChannels(joined, "dev").map((entry) => entry.name)).toEqual(["dev", "dev-ops", "pier-dev"]);
  });
});

describe("insertCompletion", () => {
  it("replaces @ and # queries with the chosen value and a space, and puts the caret after them", () => {
    expect(insertCompletion("hi @ti", { kind: "mention", start: 3, query: "ti" }, "tibo")).toEqual({
      text: "hi @tibo ",
      caret: 9,
    });
    expect(insertCompletion("@", { kind: "mention", start: 0, query: "" }, "pick")).toEqual({
      text: "@pick ",
      caret: 6,
    });
    expect(insertCompletion("see #de", { kind: "channel", start: 4, query: "de" }, "dev")).toEqual({
      text: "see #dev ",
      caret: 9,
    });
    expect(insertCompletion("#", { kind: "channel", start: 0, query: "" }, "general")).toEqual({
      text: "#general ",
      caret: 9,
    });
    expect(insertCompletion("#12", { kind: "channel", start: 0, query: "12" }, "123")).toEqual({
      text: "#123 ",
      caret: 5,
    });
  });

  it("keeps the rest of the sentence when the caret is mid-text and preserves line breaks", () => {
    const mentionDone = insertCompletion("ask @ti about it", { kind: "mention", start: 4, query: "ti" }, "tibo");
    expect(mentionDone).toEqual({ text: "ask @tibo about it", caret: 10 });
    expect(mentionDone.text.slice(mentionDone.caret)).toBe("about it");

    const gluedMention = insertCompletion("请@ti看一下", { kind: "mention", start: 1, query: "ti" }, "tibo");
    expect(gluedMention).toEqual({ text: "请@tibo 看一下", caret: 7 });

    const channelMid = insertCompletion("see #de about it", { kind: "channel", start: 4, query: "de" }, "dev");
    expect(channelMid).toEqual({ text: "see #dev about it", caret: 9 });

    const channelCjk = insertCompletion("见：#de看一下", { kind: "channel", start: 2, query: "de" }, "dev");
    expect(channelCjk).toEqual({ text: "见：#dev 看一下", caret: 7 });

    const beforeNewline = insertCompletion("see #de\nnext line", { kind: "channel", start: 4, query: "de" }, "dev");
    expect(beforeNewline).toEqual({ text: "see #dev \nnext line", caret: 9 });
  });

  it("replaces the rest of an identifier the caret was inside", () => {
    expect(insertCompletion("@tixyz rest", { kind: "mention", start: 0, query: "ti" }, "tibo")).toEqual({
      text: "@tibo rest",
      caret: 6,
    });
    expect(insertCompletion("#dexyz rest", { kind: "channel", start: 0, query: "de" }, "dev")).toEqual({
      text: "#dev rest",
      caret: 5,
    });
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

describe("archivedMentionNotice (T-239)", () => {
  const everyone = [
    { handle: "magpie", kind: "agent", archived_at: "2026-12-11T10:00:00.000Z" },
    { handle: "dario", kind: "agent", archived_at: "2026-12-11T10:00:00.000Z" },
    { handle: "scout", kind: "agent", archived_at: null },
    { handle: "alice", kind: "human" },
  ];

  it("names the archived agents a mention or a direct message would call", () => {
    expect(archivedMentionNotice(["magpie", "scout"], everyone)).toEqual({ tone: "amber", text: "@magpie is archived: it will not be woken." });
    expect(archivedMentionNotice(["Dario"], everyone, "magpie")?.text).toBe("@magpie and @dario are archived: they will not be woken.");
    expect(archivedMentionNotice([], everyone, "magpie")?.text).toBe("@magpie is archived: it will not be woken.");
  });

  it("says nothing when no one it calls is archived, or before the list is known", () => {
    expect(archivedMentionNotice(["scout", "alice"], everyone, "scout")).toBeUndefined();
    expect(archivedMentionNotice(["magpie"], undefined)).toBeUndefined();
  });
});

describe("mention notices for a renamed agent (T-752)", () => {
  const renamed = { ...makeActor("rook", "agent", { in_channel: false, joins_on_mention: true }), former_handles: ["keel"] };
  const ctx = (kind: "channel" | "private") => ({
    channelTarget: "#den",
    channelKind: kind,
    myHandle: "ada",
    channelActors: [makeActor("ada", "human", { in_channel: true, joins_on_mention: false }), renamed],
    allActors: [makeActor("ada", "human"), renamed],
  });

  it("warns of the join for its old handle as for its new one, and names it once by the handle it has now", () => {
    const warning = { tone: "amber", text: "Sending this adds @rook to #den, where they can read its full history." };
    expect(channelMentionNotice(mentionedHandles("hello @keel"), ctx("private"))).toEqual(warning);
    expect(channelMentionNotice(mentionedHandles("hello @keel and @rook"), ctx("private"))).toEqual(warning);
    expect(channelMentionNotice(mentionedHandles("hello @keel"), ctx("channel"))?.text).toBe("Sending this adds @rook to #den.");
  });

  it("says it is archived when written by its old handle", () => {
    const everyone = [{ handle: "rook", former_handles: ["keel"], kind: "agent", archived_at: "2026-12-11T10:00:00.000Z" }];
    expect(archivedMentionNotice(["keel", "rook"], everyone)?.text).toBe("@rook is archived: it will not be woken.");
  });
});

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

describe("everyoneOption (T-402)", () => {
  const person = { kind: "human" } as const;
  const inChannel = [
    makeActor("pick", "agent", { in_channel: true, joins_on_mention: false }),
    makeActor("tibo", "agent", { in_channel: true, joins_on_mention: false }),
    makeActor("max", "agent", { in_channel: false, joins_on_mention: true }),
  ];

  it("offers @all to a person in a channel, counting those in it, last until the query is all itself", () => {
    expect(everyoneOption("", inChannel, person)).toEqual({ count: 2, first: false });
    expect(everyoneOption("a", inChannel, person)).toEqual({ count: 2, first: false });
    expect(everyoneOption("ALL", inChannel, person)).toEqual({ count: 2, first: true });
    expect(everyoneOption("ti", inChannel, person)).toBeUndefined();
    expect(everyoneOption("alls", inChannel, person)).toBeUndefined();
  });

  it("offers nothing to an agent, nor where nobody is known to be in a channel", () => {
    expect(everyoneOption("all", inChannel, { kind: "agent" })).toBeUndefined();
    expect(everyoneOption("all", [makeActor("pick"), makeActor("tibo")], person)).toBeUndefined();
    expect(everyoneOption("all", [inChannel[2]!], person)).toBeUndefined();
  });

  it("numbers the people after an @all above them", () => {
    const [section] = buildMentionSections(inChannel.slice(0, 2), { target: "#dev", kind: "channel" }, 1);
    expect(section?.options.map((option) => option.index)).toEqual([1, 2]);
  });
});
