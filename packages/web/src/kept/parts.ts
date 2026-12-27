/**
 * Which of the page's lists this browser keeps, and what of each (T-2117). What is not picked here is never written.
 *
 * Loaded after the first screen, with `device.ts`. Take only types from the page's own modules: a value would move the
 * module it is from into a file of its own, and make the first load bigger.
 */

import { hashKey, type InfiniteData, type QueryKey } from "@tanstack/react-query";

import type { ChannelsResponse, InboxResponse, TaskDto, TasksResponse } from "@pier/shared/protocol";

import type { Timeline } from "../messages/timeline.ts";
import type { KeptKind, KeptShapes } from "./shapes.ts";

/** Raise it when what a kept list means changes here and the protocol's types do not. */
const FORMAT = 1;

/** Put in by `vite.config.ts`; tests run without. */
declare const PIER_KEPT_SHAPES: KeptShapes | undefined;
const shapes: Partial<KeptShapes> = typeof PIER_KEPT_SHAPES === "undefined" ? {} : PIER_KEPT_SHAPES;
export const shapeOf = (kind: KeptKind, known: Partial<KeptShapes> = shapes): string => `${FORMAT} ${known[kind] ?? ""}`;

/** How many channels' messages are kept: those looked at last. */
export const KEPT_CHANNELS = 10;
/**
 * How much of a channel and of Activity is kept, and how many threads are drawn from here: more than the tallest first
 * screen shows. Each row takes time to draw, which is what opening from here waits for.
 */
export const KEPT_ROWS = 20;

export interface KeptPart {
  /** The query's hash, or `timeline <conversation id>`: a channel's name can change, and go to another channel. */
  readonly name: string;
  readonly kind: KeptKind;
  readonly value: unknown;
}

const TIMELINE = "timeline ";
export const timelineName = (conversationId: string): string => TIMELINE + conversationId;

/** Requests asked in a message come with the whole message, and that can be from a direct conversation. */
const inboxPart = ({ requests: _requests, ...inbox }: InboxResponse): InboxResponse => inbox;
const firstRows = (inbox: InboxResponse): InboxResponse => ({ ...inboxPart(inbox), entries: inbox.entries.slice(0, KEPT_ROWS) });

/** What an agent was doing on a Task is long over when the page opens again. */
const taskPart = ({ active_run: _run, active_panel: _panel, queued_wake: _wake, ...task }: TaskDto): TaskDto => task;

/**
 * The newest messages, and of the threads under those the few short lines a channel shows (`ThreadReplyPreview`): the
 * page has them of every message it ever scrolled to. It says all of it is read: what is new is marked, and counted as
 * read, from the server's answer alone.
 */
function timelinePart(timeline: Timeline): Timeline {
  const messages = timeline.messages.slice(-KEPT_ROWS);
  const first = messages.at(0)?.conv_seq ?? 0;
  return {
    ...timeline,
    messages,
    thread_summaries: timeline.thread_summaries?.filter(({ seq }) => seq >= first),
    hasEarlier: timeline.hasEarlier || messages.length < timeline.messages.length,
    readSeqAtOpen: messages.at(-1)?.conv_seq ?? 0,
  };
}

export function partOf(queryKey: QueryKey, data: unknown): KeptPart | undefined {
  const [root, which, ...rest] = queryKey;
  if (data == null || rest.length > 0) return undefined;
  const part = (kind: KeptKind, value: unknown): KeptPart => ({ name: hashKey(queryKey), kind, value });
  // The whole of both: badges and headings count what waits in them.
  if (root === "inbox" && (which === undefined || which === "threads")) return part("inbox", inboxPart(data as InboxResponse));
  if (root === "inbox" && which === "activity") {
    const { pages, pageParams } = data as InfiniteData<InboxResponse>;
    return part("inbox", { pages: pages.slice(0, 1).map(firstRows), pageParams: pageParams.slice(0, 1) });
  }
  if (root === "tasks" && (which === "open" || which === "closed" || which === "waiting on me")) {
    const tasks = data as TasksResponse;
    return part("tasks", { ...tasks, tasks: tasks.tasks.map(taskPart) });
  }
  if ((root === "channels" || root === "actors") && which === undefined) return part(root, data);
  if (root === "timeline") {
    const timeline = data as Timeline;
    const { conversation } = timeline;
    // Only channels themselves: a thread, a Task and a Doc are conversations of their own, and so is a direct one.
    if ((conversation?.kind !== "channel" && conversation?.kind !== "private") || conversation.archived_at) return undefined;
    return { name: timelineName(conversation.id), kind: "timeline", value: timelinePart(timeline) };
  }
  return undefined;
}

/** What the page asks for, by query hash, from what was kept: a channel goes by the name it had in the kept list. */
export function listsOf(parts: ReadonlyMap<string, unknown>): Map<string, unknown> {
  const targets = new Map((parts.get(hashKey(["channels"])) as ChannelsResponse | undefined)?.channels.map(({ id, target }) => [id, target]));
  const lists = new Map<string, unknown>();
  for (const [name, value] of parts) {
    if (!name.startsWith(TIMELINE)) lists.set(name, value);
    else {
      const target = targets.get(name.slice(TIMELINE.length));
      if (target !== undefined) lists.set(hashKey(["timeline", target]), value);
    }
  }
  return lists;
}

/** The kept channels to delete: no longer among those the reader sees (`channels`), or looked at too long ago. */
export function channelsToDrop(
  kept: readonly { readonly name: string; readonly seen: number }[],
  channels: ChannelsResponse | undefined,
): readonly string[] {
  const visible = channels && new Set(channels.channels.map(({ id }) => timelineName(id)));
  const newestFirst = kept.filter(({ name }) => name.startsWith(TIMELINE)).toSorted((a, b) => b.seen - a.seen);
  const staying = newestFirst.filter(({ name }) => visible?.has(name) !== false).slice(0, KEPT_CHANNELS);
  return newestFirst.filter((each) => !staying.includes(each)).map(({ name }) => name);
}
