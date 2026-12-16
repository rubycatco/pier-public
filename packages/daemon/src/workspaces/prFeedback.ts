/**
 * What the owner wrote on a Task's open pull request (T-874): comments on its conversation, and submitted reviews
 * with their inline comments, read with the same query as its checks and Codex's reviews (prWatch.ts).
 *
 * Only words of the daemon's own `gh` account are kept: GitHub says so by `viewerDidAuthor`, and an edit by any
 * other account drops them, so one who can only read the repository cannot put words before the agent. Agents
 * write with that account too, and end what they write with their handle in backticks; the handle a text ends with
 * goes along as `signed`, and the server, which knows the agents' handles, leaves theirs out. A comment that only
 * asks Codex for a review (`@codex review`) is said nothing of: it is for Codex.
 *
 * Nothing is kept here either. The server says each once, by its id, and tells in each request which it has said and
 * whose signatures leave a text out: a reading carries only the rest, so what did not fit one frame goes in a later.
 */

import {
  DAEMON_FRAME_MAX_BYTES,
  PR_FEEDBACK_BODY_MAX,
  PR_FEEDBACK_INLINE_COUNT,
  PR_FEEDBACK_INLINE_MAX,
  PR_FEEDBACK_PER_PR,
  type PrFeedbackDto,
  type TaskPrWatchFrame,
} from "@pier/shared/protocol";

/** A comment, a review or an inline comment, as the query reads it. */
export interface FeedbackNode {
  readonly databaseId?: number | null;
  readonly url?: string;
  readonly createdAt?: string;
  readonly submittedAt?: string | null;
  readonly viewerDidAuthor?: boolean;
  readonly author?: { readonly login?: string; readonly kind?: string } | null;
  readonly editor?: { readonly login?: string } | null;
  readonly body?: string | null;
  readonly state?: string;
  readonly path?: string;
  readonly line?: number | null;
  readonly originalLine?: number | null;
  readonly comments?: { readonly totalCount?: number; readonly nodes?: readonly FeedbackNode[] | null } | null;
}

const AUTHORED = "databaseId url createdAt viewerDidAuthor author { kind: __typename login } editor { login } body";

/** The fields prWatch.ts asks of each open pull request for this: its last comments, and its last submitted reviews. */
export const FEEDBACK_FIELDS = `comments(last: 100) { nodes { ${AUTHORED} } }
  people: reviews(last: 30, states: [APPROVED, CHANGES_REQUESTED, COMMENTED]) { nodes { ${AUTHORED} state submittedAt
    comments(first: ${PR_FEEDBACK_INLINE_COUNT}) { totalCount nodes { ${AUTHORED} path line originalLine } } } }`;

/** Written by the daemon's own account, as a person, and edited by no other. */
function ownWords(node: FeedbackNode): node is FeedbackNode & { databaseId: number; url: string } {
  const login = node.author?.login;
  return (
    node.viewerDidAuthor === true &&
    node.author?.kind === "User" &&
    typeof login === "string" &&
    (node.editor === null || node.editor === undefined || node.editor.login === login) &&
    typeof node.databaseId === "number" &&
    typeof node.url === "string" &&
    node.url.length <= 500
  );
}

/**
 * The handle a text is signed with: its last line ends with one in backticks, `kit` or `@kit`, after the start
 * of the line, a space after punctuation, or a dash. "Hand it to `kit`" is not a signature; "Done. `kit`" is.
 */
const SIGNATURE = /(?:^|[.,;:!?)\]。，；：！？）—–-]\s*)`@?([a-z0-9][a-z0-9_-]{0,31})`$/i;

export function signatureOf(body: string): string | undefined {
  const last = body.trimEnd().split("\n").at(-1)?.trim() ?? "";
  return SIGNATURE.exec(last)?.[1]?.toLowerCase();
}

/** Only asks Codex for something: each line it has starts with `@codex`. */
const forCodex = (body: string): boolean => {
  const lines = body.split("\n").filter((line) => line.trim() !== "");
  return lines.length > 0 && lines.every((line) => /^\s*@codex\b/i.test(line));
};

/** At most `max` UTF-16 units, without leaving half a character at the end. */
function cut(text: string, max: number): { readonly body: string; readonly cut?: true } {
  if (text.length <= max) return { body: text };
  let body = text.slice(0, max);
  if (/[\uD800-\uDBFF]$/.test(body)) body = body.slice(0, -1);
  return { body, cut: true };
}

const signed = (body: string): { readonly signed?: string } => {
  const handle = signatureOf(body);
  return handle === undefined ? {} : { signed: handle };
};

const ACTIONS: Readonly<Record<string, PrFeedbackDto["action"]>> = { COMMENTED: "reviewed", APPROVED: "approved", CHANGES_REQUESTED: "changes_requested" };

/**
 * The owner's comments and reviews on a pull request since `since` (the Task was made), oldest first. A review
 * counts with its inline comments; one with neither text nor inline comments of the owner's is said only when it
 * approves or asks for changes.
 */
export function feedbackOf(comments: readonly FeedbackNode[], reviews: readonly FeedbackNode[], since: number): PrFeedbackDto[] {
  const feedback: PrFeedbackDto[] = [];
  const after = (at: string | null | undefined): at is string => typeof at === "string" && Date.parse(at) >= since;
  for (const node of comments) {
    const body = node.body?.trim() ?? "";
    if (!ownWords(node) || !after(node.createdAt) || body === "" || forCodex(body)) continue;
    feedback.push({ id: `comment:${node.databaseId}`, url: node.url, author: node.author!.login!, action: "commented", created_at: node.createdAt, ...cut(body, PR_FEEDBACK_BODY_MAX), ...signed(body) });
  }
  for (const node of reviews) {
    const action = ACTIONS[node.state ?? ""];
    const at = node.submittedAt ?? node.createdAt;
    if (action === undefined || !ownWords(node) || !after(at)) continue;
    const body = node.body?.trim() ?? "";
    const read = node.comments?.nodes ?? [];
    const inline = read.flatMap((each) => {
      const text = each.body?.trim() ?? "";
      if (!ownWords(each) || text === "") return [];
      return [{ path: (each.path ?? "").slice(0, 500), line: each.line ?? each.originalLine ?? null, url: each.url, ...cut(text, PR_FEEDBACK_INLINE_MAX), ...signed(text) }];
    });
    const more = Math.max(0, (node.comments?.totalCount ?? read.length) - read.length);
    if (body === "" && inline.length === 0 && more === 0 && action === "reviewed") continue;
    feedback.push({
      id: `review:${node.databaseId}`,
      url: node.url,
      author: node.author!.login!,
      action,
      created_at: at,
      ...cut(body, PR_FEEDBACK_BODY_MAX),
      ...signed(body),
      ...(inline.length === 0 ? {} : { inline }),
      ...(more === 0 ? {} : { more }),
    });
  }
  return feedback.toSorted((a, b) => a.created_at.localeCompare(b.created_at)).slice(-PR_FEEDBACK_PER_PR);
}

type TaskAnswer = TaskPrWatchFrame["tasks"][number];

/** Most of a frame the feedback may take, whatever room is left. */
export const FEEDBACK_MAX_BYTES = 300_000;
/** Room kept for what the frame holds besides the Tasks' answers (`type`, `request_id`). */
const FRAME_ROOM = 1_000;

const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

/** The same feedback without its words: what is left is its link, whose it is, and whom it is signed by. */
const linkOnly = (each: PrFeedbackDto): PrFeedbackDto => ({
  ...each,
  ...(each.body === "" ? {} : { body: "", cut: true as const }),
  ...(each.inline === undefined ? {} : { inline: each.inline.map((one) => ({ ...one, body: "", cut: true as const })) }),
});

/**
 * The answers as they fit one frame (`DAEMON_FRAME_MAX_BYTES`), which closes the connection when larger: what was
 * read of checks, reviews and states always goes, and the feedback in what room is left of it, up to
 * `FEEDBACK_MAX_BYTES`. The newest goes first, with its words, and what does not fit waits: once the server has
 * said what went, it says so in the next request, and what waited gets the room. Only when not one piece fits with
 * its words do they go by their links, newest first, so that something is said all the same. Should the whole
 * still not fit, it goes without feedback.
 */
export function fitFeedback(tasks: readonly TaskAnswer[], maxFrame: number = DAEMON_FRAME_MAX_BYTES): TaskAnswer[] {
  const bare = tasks.map((task) => ({ ...task, prs: task.prs.map(({ feedback: _feedback, ...pr }) => pr) }));
  const all = tasks
    .flatMap((task, t) => task.prs.flatMap((pr, p) => (pr.feedback ?? []).map((each) => ({ at: `${t}/${p}`, each }))))
    .toSorted((a, b) => b.each.created_at.localeCompare(a.each.created_at));
  if (all.length === 0) return bare;
  const room = Math.min(FEEDBACK_MAX_BYTES, maxFrame - FRAME_ROOM - bytes({ type: "task:pr_watch", request_id: "", tasks: bare }));
  const take = (shown: (each: PrFeedbackDto) => PrFeedbackDto): Map<string, PrFeedbackDto[]> => {
    const kept = new Map<string, PrFeedbackDto[]>();
    let left = room;
    for (const { at, each } of all) {
      // A comma before each piece, and `,"feedback":[]` for the first of a pull request.
      const one = shown(each);
      const size = bytes(one) + 1 + (kept.has(at) ? 0 : 16);
      if (size > left) continue;
      left -= size;
      kept.set(at, [...(kept.get(at) ?? []), one]);
    }
    return kept;
  };
  const withWords = take((each) => each);
  const kept = withWords.size > 0 ? withWords : take(linkOnly);
  const fitted = bare.map((task, t) => ({
    ...task,
    prs: task.prs.map((pr, p) => {
      const some = kept.get(`${t}/${p}`);
      return some === undefined ? pr : { ...pr, feedback: some.toSorted((a, b) => a.created_at.localeCompare(b.created_at)) };
    }),
  }));
  return bytes({ type: "task:pr_watch", request_id: "", tasks: fitted }) + FRAME_ROOM <= maxFrame ? fitted : bare;
}
