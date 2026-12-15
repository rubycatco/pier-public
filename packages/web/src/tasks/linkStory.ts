/**
 * The Map view (T-679): `GET /api/links` read as one story around its center, left to right. What it came from
 * (the chain of messages and Tasks it was made from, the Tasks needed first, the Doc it is part of), the center, and
 * what it led to (Tasks made from it, Tasks waiting for it, Tasks under a Doc, the Docs its result names). A node
 * linked to the center only by a name written in a brief or a result is not part of the story: it is listed apart,
 * as a mention, apart by who names whom, so the few relations Pier records are what the eye meets first. Nodes further out are in the outline.
 */

import { type LinkEdgeDto, type LinkNodeDto, type LinkRelation, type LinksResponse } from "@pier/shared/protocol";

export interface StoryItem {
  readonly node: LinkNodeDto;
  readonly relations: readonly LinkRelation[];
  /** Where the relation is written (`T-576:15`), when it is. */
  readonly at?: string | undefined;
}

/** The groups the story is told in, each with the words written on its line to the center. */
export type StoryGroup = "started" | "needs" | "part_of" | "reports" | "made_from_it" | "waits_for_it" | "under_it" | "result_names";

export const STORY_GROUPS: Record<StoryGroup, { readonly title: string; readonly line: string }> = {
  started: { title: "Started by", line: "started it" },
  needs: { title: "Needed first", line: "needed first" },
  part_of: { title: "Part of", line: "part of" },
  reports: { title: "Reports here", line: "reports here" },
  made_from_it: { title: "Made from it", line: "made from it" },
  waits_for_it: { title: "Waiting for it", line: "waits for it" },
  under_it: { title: "Under it", line: "part of it" },
  result_names: { title: "Its result names", line: "named in result" },
};

const LEFT: readonly StoryGroup[] = ["started", "needs", "part_of"];
const RIGHT: readonly StoryGroup[] = ["made_from_it", "waits_for_it", "under_it", "reports", "result_names"];

export interface LinkStory {
  readonly center: LinkNodeDto | undefined;
  /**
   * What the center was made from, the oldest first: the message a Task was made from, and when that is a Task's or
   * a Doc's own message or a Task, what that was made from in turn, up to three steps.
   */
  readonly chain: readonly LinkNodeDto[];
  /** The groups on each side, in reading order, only those with something in them. */
  readonly left: readonly { readonly group: StoryGroup; readonly items: readonly StoryItem[] }[];
  readonly right: readonly { readonly group: StoryGroup; readonly items: readonly StoryItem[] }[];
  /** What the center's brief or result names, linked to it by nothing else. */
  readonly names: readonly StoryItem[];
  /** What names the center in its brief or result, linked to it by nothing else. */
  readonly namedBy: readonly StoryItem[];
  /** How many nodes are further out than the story tells: the outline has them. */
  readonly further: number;
}

const MAX_CHAIN = 3;

/** Which group an edge at the center goes in, from the side it is on; undefined for one that is only a name. */
function groupOf(relations: readonly LinkRelation[], side: "up" | "down", node: LinkNodeDto): StoryGroup | "named" {
  if (side === "up") {
    if (relations.includes("made_from")) return "started";
    if (relations.includes("needed_by")) return "needs";
    if (relations.includes("outcome")) return "part_of";
    if (relations.includes("reports_here")) return "reports";
    return "named";
  }
  if (relations.includes("made_from")) return "made_from_it";
  if (relations.includes("needed_by")) return "waits_for_it";
  if (relations.includes("outcome")) return "under_it";
  if (relations.includes("reports_here")) return "reports";
  // A result naming a Doc says what the work produced; a result naming a Task is only a mention of it.
  if (relations.includes("named_in_result") && node.kind === "doc") return "result_names";
  return "named";
}

/**
 * Who names whom, by the relation and the way the edge runs (`LinkEdgeDto`): a brief edge runs from what is named to
 * the Task whose brief names it, a result edge from the Task whose result names it to what is named.
 */
function centerNames(relations: readonly LinkRelation[], side: "up" | "down"): boolean {
  return side === "up" ? relations.includes("named_in_brief") : relations.includes("named_in_result");
}

const named = (relations: readonly LinkRelation[]): boolean =>
  relations.every((relation) => relation === "named_in_brief" || relation === "named_in_result");

/** The story around the center. Every node at the center's edges is told once; the rest is counted as `further`. */
export function linkStory(links: LinksResponse): LinkStory {
  const byId = new Map(links.nodes.map((node) => [node.id, node]));
  const center = byId.get(links.center);
  const madeFrom = (id: string): LinkEdgeDto | undefined =>
    links.edges.find((edge) => edge.to === id && edge.relations.includes("made_from") && byId.get(edge.from)?.side !== "down");
  const chain: LinkNodeDto[] = [];
  for (let edge = madeFrom(links.center); edge !== undefined && chain.length < MAX_CHAIN; edge = madeFrom(edge.from)) {
    const node = byId.get(edge.from);
    if (node === undefined || chain.includes(node) || node.id === links.center) break;
    chain.unshift(node);
  }
  const groups = new Map<StoryGroup, StoryItem[]>();
  const names: StoryItem[] = [];
  const namedBy: StoryItem[] = [];
  const told = new Set<string>([links.center, ...chain.map((node) => node.id)]);
  // A node a recorded relation and a name both join to the center is told by the relation.
  const edges = links.edges.toSorted((a, b) => Number(named(a.relations)) - Number(named(b.relations)));
  for (const edge of edges) {
    const side = edge.to === links.center ? "up" : edge.from === links.center ? "down" : undefined;
    if (side === undefined) continue;
    const node = byId.get(side === "up" ? edge.from : edge.to);
    if (node === undefined) continue;
    const item: StoryItem = { node, relations: edge.relations, ...(edge.at === undefined ? {} : { at: edge.at }) };
    const group = groupOf(edge.relations, side, node);
    // The direct origin is told as the end of the chain.
    if (group === "started" && chain.at(-1)?.id === node.id) continue;
    if (told.has(node.id)) continue;
    told.add(node.id);
    if (group === "named") (centerNames(edge.relations, side) ? names : namedBy).push(item);
    else groups.set(group, [...(groups.get(group) ?? []), item]);
  }
  const sideOf = (order: readonly StoryGroup[]) =>
    order.flatMap((group) => {
      const items = groups.get(group);
      return items === undefined ? [] : [{ group, items }];
    });
  return {
    center,
    chain,
    left: sideOf(LEFT),
    right: sideOf(RIGHT),
    names,
    namedBy,
    further: links.nodes.filter((node) => !told.has(node.id)).length,
  };
}

/** Whether the story has anything besides its center. */
export const storyIsEmpty = (story: LinkStory): boolean =>
  story.chain.length === 0 && story.left.length === 0 && story.right.length === 0 && story.names.length === 0 && story.namedBy.length === 0;

/**
 * For each Task or Doc that a relation Pier records joins to the center, that relation in the words the Map writes on
 * its line (`part of it`, `made from it`): what a place that mentions the center also is to it (T-627). A name in a
 * brief or a result is no tag: the mention already says it. Relations both ways are all kept, each once.
 */
export function mentionTags(links: LinksResponse): ReadonlyMap<string, string> {
  const byId = new Map(links.nodes.map((node) => [node.id, node]));
  const tags = new Map<string, string[]>();
  for (const edge of links.edges) {
    const side = edge.to === links.center ? "up" : edge.from === links.center ? "down" : undefined;
    if (side === undefined) continue;
    const node = byId.get(side === "up" ? edge.from : edge.to);
    if (node === undefined || node.id === links.center) continue;
    for (const relation of edge.relations) {
      const group = groupOf([relation], side, node);
      if (group === "named" || group === "result_names") continue;
      const known = tags.get(node.id) ?? [];
      const line = STORY_GROUPS[group].line;
      if (!known.includes(line)) tags.set(node.id, [...known, line]);
    }
  }
  return new Map([...tags].map(([id, lines]) => [id, lines.join(" · ")]));
}
