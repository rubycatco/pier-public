/**
 * `pier read <ref> --refs` in text: after each reference to it, what Pier recorded around it (D-91 §5 item 3, T-626),
 * read from `GET /api/links`. Only the relations that touch the center itself are listed,
 * and of those only the recorded ones: a name written in a brief or a result is a reference, listed above already or
 * not at all. Which of them the reader may see is the server's to judge; this only picks rows from its answer.
 */

import {
  LINK_RELATIONS,
  LINKS_MAX_NODES,
  NAMED_LINK_RELATIONS,
  type LinkNodeDto,
  type LinkRelation,
  type LinkReportDto,
  type LinksResponse,
  type LinkTaskNodeDto,
} from "@pier/shared/protocol";

/** One row: what the relation is, seen from the center, and what it leads to. */
export interface RecordedRow {
  readonly label: string;
  readonly text: string;
}

const isNamed = (relation: LinkRelation): boolean => NAMED_LINK_RELATIONS.includes(relation);

const statusWord = (status: string): string => status.replace("_", " ");

function nodeText(node: LinkNodeDto | undefined, id: string): string {
  if (node === undefined) return id;
  switch (node.kind) {
    case "task":
      return `${node.ref}  ${statusWord(node.status)}  ${node.title ?? "(a Task you cannot see)"}`;
    case "doc":
      return `${node.ref}  ${node.title}`;
    case "message":
      return `${node.ref}  @${node.sender_handle}  ${node.excerpt}`;
    case "thread":
      return `${node.root}  @${node.sender_handle}  ${node.excerpt}`;
  }
}

const reportsText = (reports: readonly LinkReportDto[]): string => reports.map((report) => `${report.kind} ${report.ref}`).join(" · ");

function prsText(task: LinkTaskNodeDto): string {
  return task.prs
    .map(({ pr, state, deployed }) => `${pr} ${state}${state === "merged" && deployed !== undefined ? (deployed ? ", deployed" : ", not deployed") : ""}`)
    .join(" · ");
}

/** The row of one recorded relation between the center and the node at the edge's other end. */
function rowOf(relation: LinkRelation, upstream: boolean, other: LinkNodeDto | undefined, otherId: string, at: string | undefined): RecordedRow {
  const text = nodeText(other, otherId);
  switch (relation) {
    case "made_from":
      // `at` belongs to the first relation written in a message, which of the recorded ones is only `made_from`.
      // Not labelled "made from": a word "from" before a closing quote reads as an import to the bundle's check.
      if (upstream) {
        if (other?.kind === "message" || at === undefined) return { label: "origin", text };
        return { label: "origin", text: `${at}  in ${text}` };
      }
      return { label: "made here", text: at === undefined ? text : `${text}  (from ${at})` };
    case "needed_by":
      return { label: upstream ? "needs" : "needed by", text };
    case "outcome":
      return { label: "outcome", text };
    case "reports_here": {
      // Where it reported is its own reports, never the edge's `at`, which says where it was made from.
      const reports = other?.kind === "task" && other.reports.length > 0 ? `  (${reportsText(other.reports)})` : "";
      return { label: "reports here", text: `${text}${reports}` };
    }
    case "named_in_brief":
    case "named_in_result":
      return { label: "named", text };
  }
}

/** The recorded relations around the center, upstream first, each kind in `LINK_RELATIONS` order. */
export function recordedRows(links: LinksResponse): RecordedRow[] {
  const nodes = new Map(links.nodes.map((node) => [node.id, node]));
  const touching = links.edges.filter((edge) => edge.from === links.center || edge.to === links.center);
  const rows: RecordedRow[] = [];
  for (const upstream of [true, false]) {
    for (const relation of LINK_RELATIONS) {
      if (isNamed(relation)) continue;
      for (const edge of touching) {
        if ((edge.to === links.center) !== upstream || !edge.relations.includes(relation)) continue;
        const otherId = upstream ? edge.from : edge.to;
        rows.push(rowOf(relation, upstream, nodes.get(otherId), otherId, edge.at));
      }
    }
  }
  const center = nodes.get(links.center);
  if (center?.kind === "task") {
    if (center.reports.length > 0) rows.push({ label: "reports", text: reportsText(center.reports) });
    if (center.prs.length > 0) rows.push({ label: "PRs", text: prsText(center) });
  }
  return rows;
}

/**
 * What follows each reference in `pier read <ref> --refs`: the recorded relations, or why they could not be read.
 * It starts with a blank line, so the references before it read as they always have.
 */
export function formatRecorded(ref: string, answer: { readonly links: LinksResponse } | { readonly error: string }): string {
  if ("error" in answer) return `\n\nIts recorded relations could not be read: ${answer.error}`;
  const { links } = answer;
  const rows = recordedRows(links);
  // Cut at exactly the limit can still hold every node: say only that some may be missing.
  const cut = links.truncated && links.nodes.length >= LINKS_MAX_NODES ? `\nPier reads at most ${LINKS_MAX_NODES} nodes around it, so some may be missing here.` : "";
  if (rows.length === 0) return `\n\nNothing is recorded around ${ref} beyond the references above.${cut}`;
  const width = Math.max(...rows.map((row) => row.label.length));
  const lines = rows.map((row) => `  ${row.label.padEnd(width)}  ${row.text}`);
  return `\n\nRecorded around ${ref}:\n${lines.join("\n")}${cut}`;
}
