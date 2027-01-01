/** A New Task keeps one draft per source in the signed-in workspace, including a retry after a lost response. */
import type { ConversationDto, CreateTaskBody, DocDto, MessageDto, TaskModelDto } from "@pier/shared/protocol";

import { streamOf, type Place } from "../routes.ts";
import { buildCreateTaskBody, type HomeFilterValue } from "./board.ts";
import { buildDocTaskBody, type DocTaskSource } from "./docTaskBody.ts";

type Home = Pick<ConversationDto, "id" | "target" | "kind">;

export type TaskStart =
  | { readonly kind: "message"; readonly home: Home; readonly message: MessageDto; readonly reference: string }
  | { readonly kind: "doc"; readonly home: Home | null; readonly source: DocTaskSource; readonly passageStart?: number | undefined }
  | { readonly kind: "board"; readonly home: Home | null; readonly outcome?: string | undefined }
  | { readonly kind: "global"; readonly home: Home | null };

/** The command and Board provide the channel target. Bind it to one id before loading or editing a draft. */
export type TaskOrigin =
  | Extract<TaskStart, { kind: "message" | "doc" }>
  | { readonly kind: "global"; readonly place: Place | undefined }
  | { readonly kind: "board"; readonly target: string | undefined; readonly outcome?: string | undefined };

export function channelOnScreen(place: Place | undefined): string | undefined {
  return place?.kind === "conversation" ? streamOf(place.target) : place?.kind === "docs" ? place.home : undefined;
}

export function resolveStart(origin: TaskOrigin, channels: readonly Home[] | undefined, loaded?: Home): TaskStart | undefined {
  if (origin.kind === "doc" || origin.kind === "message") return origin;
  if (origin.kind === "global" && (loaded?.kind === "channel" || loaded?.kind === "private")) return { kind: "global", home: loaded };
  const target = origin.kind === "global" ? channelOnScreen(origin.place) : origin.target;
  if (target === undefined || !target.startsWith("#")) return { ...origin, home: null };
  const home = channels?.find((channel) => channel.target === target);
  return home === undefined ? undefined : { ...origin, home };
}

export interface CreationDraft {
  readonly title: string;
  readonly brief: string;
  readonly assignee: string | null;
  /** What was chosen for whoever gets it; null is their own. */
  readonly model: TaskModelDto | null;
  /** Undefined until the person chooses or overrides the suggested Home. */
  readonly home?: Home | null | undefined;
  readonly outcome: boolean;
  readonly append: boolean;
  readonly key: string;
}

export function boardHome(channel: string | undefined, filter: HomeFilterValue, outcome: string | undefined): string | undefined {
  return channel ?? (outcome === undefined && filter.startsWith("#") ? filter : undefined);
}

export function draftFor(start: TaskStart): string {
  switch (start.kind) {
    case "message": return start.message.id;
    case "doc": return JSON.stringify([start.source.doc, start.passageStart, start.source.quote]);
    case "board": return JSON.stringify(["board", start.home?.id, start.outcome]);
    case "global": return JSON.stringify(["global", start.home?.id]);
  }
}

export function newDraft(start: TaskStart, key: string): CreationDraft {
  const doc = start.kind === "doc" ? start.source : undefined;
  return { key, title: doc?.title ?? "", brief: doc?.brief ?? "", assignee: null, model: null, outcome: true, append: doc?.canAppend ?? false };
}

/** The Board can show a channel and work from a different Doc together. Never let a private Doc widen the audience. */
export function creationContext(start: TaskStart, draft: CreationDraft, work?: Pick<DocDto, "ref" | "home">) {
  const label = start.kind === "doc" ? start.source.doc : start.kind === "board" ? start.outcome : undefined;
  const linked = start.kind === "board" && draft.outcome ? start.outcome : undefined;
  const doc = linked !== undefined && work?.ref === linked ? work : undefined;
  const restricted = doc?.home != null && doc.home.kind !== "channel";
  const fixed = start.kind === "message" || (start.kind === "doc" && start.source.homeFixed) || restricted;
  const conflict = restricted && start.home !== null && start.home.id !== doc.home?.id;
  const initial = start.home ?? doc?.home ?? null;
  const home = fixed || draft.home === undefined ? initial : draft.home;
  return { label, linked, home, fixed, conflict, unresolved: linked !== undefined && doc === undefined };
}

/** Pin writes to channel ids. The server checks the source Home again. */
export function creationBody(start: TaskStart, draft: CreationDraft, context: ReturnType<typeof creationContext>): CreateTaskBody | undefined {
  if (context.conflict || context.unresolved) return undefined;
  const home = context.home?.id ?? null;
  const values = { ...draft, home };
  const fields = start.kind === "doc"
    ? buildDocTaskBody(start.source, values)
    : buildCreateTaskBody(values);
  if (fields === undefined) return undefined;
  const model = draft.assignee === null ? null : draft.model;
  const body = { ...fields, ...(model === null ? {} : { model: model.name }), idempotency_key: draft.key };
  if (start.kind === "message") {
    return { ...body, from_message: { target: start.message.conversation_id, seq: start.message.conv_seq } };
  }
  if (context.linked !== undefined) return { ...body, home, from_doc: { doc: context.linked } };
  return body;
}
