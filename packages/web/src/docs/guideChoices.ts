/**
 * The Docs an owner may bind to a channel as its guide, as choices in a list: those everyone in the channel sees
 * (kept in the channel itself, in a public channel, or seen by everybody), and not archived. The server decides
 * in the end; this only keeps the list to what it would take.
 */

import type { ChannelGuideDto, DocDto } from "@pier/shared/protocol";

export interface GuideChoice {
  /** A Doc such as `D-2`, or null for no guide. */
  readonly value: string | null;
  /** Unique: it names the Doc by its number, since two Docs may share a title. */
  readonly label: string;
}

export const NO_GUIDE: GuideChoice = { value: null, label: "None" };

const labelOf = (doc: { readonly ref: string; readonly title: string }): string => `${doc.ref} · ${doc.title}`;

export function guideChoices(docs: readonly DocDto[], channel: { readonly id: string }, current: ChannelGuideDto | null): GuideChoice[] {
  const bindable = docs.filter(
    (doc) =>
      doc.status !== "archived" &&
      (doc.home === null || (doc.home.kind === "channel" && doc.home.archived_at == null) || doc.home.id === channel.id),
  );
  const choices = bindable.map((doc) => ({ value: doc.ref, label: labelOf(doc) }));
  // The Doc bound now is always a choice, even when the list does not hold it, so that the list shows it.
  const kept = current === null || choices.some((choice) => choice.value === current.doc) ? [] : [{ value: current.doc, label: labelOf({ ref: current.doc, title: current.title }) }];
  return [NO_GUIDE, ...kept, ...choices];
}
