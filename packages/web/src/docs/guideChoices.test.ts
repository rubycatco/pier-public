import { describe, expect, it } from "vitest";

import type { ConversationDto, DocDto } from "@pier/shared/protocol";

import { guideChoices } from "./guideChoices.ts";

const CHANNEL = { id: "c0000000-0000-4000-8000-000000000001" };
const home = (id: string, kind: ConversationDto["kind"], name: string): ConversationDto =>
  ({ id, kind, name, target: kind === "dm" ? `@${name}` : `#${name}` }) as ConversationDto;
const doc = (number: number, title: string, changes: Partial<DocDto> = {}): DocDto =>
  ({ id: `d-${number}`, ref: `D-${number}`, title, status: "working", home: null, ...changes }) as DocDto;

describe("the Docs offered as a channel's guide", () => {
  it("are those everyone in the channel sees, not archived, each named by its number", () => {
    const docs = [
      doc(1, "Everyone's"),
      doc(2, "Kept here", { home: home(CHANNEL.id, "private", "dev") }),
      doc(3, "In a public channel", { home: home("c-2", "channel", "general") }),
      doc(4, "In another private channel", { home: home("c-3", "private", "secret") }),
      doc(5, "In a DM", { home: home("c-4", "dm", "pick") }),
      doc(6, "Archived", { status: "archived" }),
      doc(7, "Everyone's"),
      doc(8, "In an archived public channel", {
        home: { ...home("c-5", "channel", "old-public"), target: "c-5", archived_at: "2026-12-09T05:00:00.000Z" },
      }),
    ];

    expect(guideChoices(docs, CHANNEL, null)).toEqual([
      { value: null, label: "None" },
      { value: "D-1", label: "D-1 · Everyone's" },
      { value: "D-2", label: "D-2 · Kept here" },
      { value: "D-3", label: "D-3 · In a public channel" },
      { value: "D-7", label: "D-7 · Everyone's" },
    ]);
  });

  it("hold the Doc bound now, even when the list of Docs does not", () => {
    const choices = guideChoices([doc(1, "Everyone's")], CHANNEL, { doc: "D-9", title: "Old rules", version: 4 });

    expect(choices.map((choice) => choice.value)).toEqual([null, "D-9", "D-1"]);
    expect(guideChoices([doc(1, "Everyone's")], CHANNEL, { doc: "D-1", title: "Everyone's", version: 1 })).toHaveLength(2);
  });
});
