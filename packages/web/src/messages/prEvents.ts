/**
 * What Pier server says of a Task's pull requests in its workroom (server `tasks/prWatch.ts`), read back from the
 * event's text so a run of them can fold into one row that says where each pull request stands now, together with
 * the build it went live with. Both the current wording and the longer one said before T-706 are read, so older
 * timelines fold too.
 */

export type PrEvent =
  | { readonly kind: "watch"; readonly pr: string }
  | { readonly kind: "checks"; readonly pr: string; readonly head: string; readonly pass: true; readonly count: number }
  | { readonly kind: "checks"; readonly pr: string; readonly head: string; readonly pass: false; readonly failed: string }
  | { readonly kind: "review"; readonly pr: string; readonly head: string; readonly review: string; readonly outcome: string; readonly found: boolean }
  | { readonly kind: "merged"; readonly pr: string; readonly commit: string }
  | { readonly kind: "closed"; readonly pr: string; readonly head: string }
  /**
   * A build went live with these pull requests of the Task, named by number only (server `tasks/announceRelease.ts`):
   * the server's own, or a deployment of `repo` (server `tasks/releaseWatch.ts`, T-1305).
   */
  | { readonly kind: "live"; readonly numbers: readonly number[]; readonly build: string; readonly repo?: string };

const PR = String.raw`([\w.-]+\/[\w.-]+#\d+)`;
const SHA = "([0-9a-f]{7,40})";

const WATCH = new RegExp(`^(?:watches ${PR}|sees ${PR} open again and watches it) (?:for |\\()`);
const PASS = new RegExp(`^${PR}: checks pass (?:again )?at ${SHA} \\((\\d+)/\\d+\\)`);
const PASS_BEFORE = new RegExp(`^sees the checks on ${PR} pass (?:again )?at ${SHA}(?:, after failing)?: (?:the (1) check|all (\\d+) checks)`);
const FAIL = new RegExp(`^${PR}: checks fail (?:again )?at ${SHA}(?:, after passing)?\\. Failed: (.+)\\.$`);
const FAIL_BEFORE = new RegExp(`^sees the checks on ${PR} fail (?:again )?at ${SHA}(?:, after passing)?: (.+)\\.$`);
const REVIEW = new RegExp(`^${PR}: Codex (code|security) review at ${SHA} (found nothing|found something|is done|ended as [\\w-]+)`);
const REVIEW_BEFORE = new RegExp(`^sees Codex's (code|security) review of ${PR} at ${SHA}: it (found nothing|found something|is done|ended as [\\w-]+)`);
const MERGED = new RegExp(`^(?:sees )?${PR} merged as ${SHA}`);
const CLOSED = new RegExp(`^(?:sees )?${PR} closed without (?:being merged|merging), at ${SHA}`);
// `v161 (2fa718c)` says its commit too, which is what the row shows.
const LIVE = /^is live at (?:v\d[\w.+-]* \(([0-9a-f]{7})\)|([0-9a-f]{7})), with PRs? (#\d+(?:, #\d+)*) of this Task\.$/;
// Another repository's deployment: `sees acme/shop live at 3b90c62 (production), with PR #12 of this Task.`
const LIVE_ELSEWHERE = /^sees ([\w.-]+\/[\w.-]+) live at ([0-9a-f]{7}) \([\w.-]+\), with PRs? (#\d+(?:, #\d+)*) of this Task\.$/;

const short = (sha: string): string => sha.slice(0, 7);

/** What a pull request event of Pier server's says, or undefined for any other text. */
export function parsePrEvent(content: string): PrEvent | undefined {
  let match = WATCH.exec(content);
  if (match) return { kind: "watch", pr: (match[1] ?? match[2])! };
  if ((match = PASS.exec(content))) return { kind: "checks", pr: match[1]!, head: short(match[2]!), pass: true, count: Number(match[3]) };
  if ((match = PASS_BEFORE.exec(content))) {
    return { kind: "checks", pr: match[1]!, head: short(match[2]!), pass: true, count: Number(match[3] ?? match[4]) };
  }
  if ((match = FAIL.exec(content) ?? FAIL_BEFORE.exec(content))) {
    // Names said before T-706 carry "(failure)", which the line says already.
    return { kind: "checks", pr: match[1]!, head: short(match[2]!), pass: false, failed: match[3]!.replaceAll(" (failure)", "") };
  }
  if ((match = REVIEW.exec(content))) return review(match[1]!, match[3]!, match[2]!, match[4]!);
  if ((match = REVIEW_BEFORE.exec(content))) return review(match[2]!, match[3]!, match[1]!, match[4]!);
  if ((match = MERGED.exec(content))) return { kind: "merged", pr: match[1]!, commit: short(match[2]!) };
  if ((match = CLOSED.exec(content))) return { kind: "closed", pr: match[1]!, head: short(match[2]!) };
  if ((match = LIVE.exec(content))) {
    return { kind: "live", numbers: match[3]!.split(", ").map((each) => Number(each.slice(1))), build: match[1] ?? match[2]! };
  }
  if ((match = LIVE_ELSEWHERE.exec(content))) {
    return { kind: "live", numbers: match[3]!.split(", ").map((each) => Number(each.slice(1))), build: match[2]!, repo: match[1]! };
  }
  return undefined;
}

function review(pr: string, head: string, kind: string, outcome: string): PrEvent {
  return { kind: "review", pr, head: short(head), review: kind, outcome: outcome === "is done" ? "done" : outcome, found: outcome === "found something" };
}

/**
 * The event as a person reads it once unfolded: a merge without the instruction to the agent that follows it. Other
 * events read as they are.
 */
export function prEventText(content: string): string {
  const merged = MERGED.exec(content);
  return merged ? `${merged[1]} merged as ${short(merged[2]!)}.` : content;
}

/** One part of a pull request's state: `bad` needs looking at, `good` is through. */
export interface PrPart {
  readonly text: string;
  readonly tone: "good" | "bad" | "plain";
}

export interface PrState {
  /** `PR #n`, with the repository only when the timeline names more than one. */
  readonly label: string;
  readonly parts: readonly PrPart[];
}

type Review = Extract<PrEvent, { kind: "review" }>;
/** The parts of a pull request's state, in the order they are said. */
const SLOTS = ["checks", "codex", "end", "live"] as const;
type Slots = Partial<Record<(typeof SLOTS)[number], PrPart>>;

/** The repositories whose deployments the server read (T-1305): none of them is the server's own. */
const deployedElsewhere = (events: readonly PrEvent[]): Set<string> =>
  new Set(events.flatMap((event) => (event.kind === "live" && event.repo !== undefined ? [event.repo.toLowerCase()] : [])));

/**
 * The pull request a live build's `#n` is: the one of that number seen so far, or one known by its number alone when
 * none or several are (the server's announcement does not say the repository, so two repositories' `#n` stay apart
 * from it). The server's own build is never one of a repository it read deployments of (`elsewhere`), whichever is
 * said first. A deployment of another repository names its repository, so only that one's `#n` is it.
 */
function liveKey(number: number, known: Iterable<string>, elsewhere: ReadonlySet<string>, repo?: string): string {
  if (repo !== undefined) {
    const named = `${repo}#${number}`.toLowerCase();
    return [...known].find((pr) => pr.toLowerCase() === named) ?? `${repo}#${number}`;
  }
  const matches = [...known].filter((pr) => pr.includes("/") && pr.endsWith(`#${number}`) && !elsewhere.has(pr.split("#")[0]!.toLowerCase()));
  return matches.length === 1 ? matches[0]! : `#${number}`;
}

/**
 * Each pull request's events, in the order the pull requests first appear; a live build counts for each it names.
 * `known` are pull requests seen before these events, for a live build's number; `elsewhere`, as `deployedElsewhere`
 * of the whole timeline.
 */
function eventsByPr(events: readonly PrEvent[], known: Iterable<string> = [], elsewhere = deployedElsewhere(events)): Map<string, PrEvent[]> {
  const byPr = new Map<string, PrEvent[]>();
  const seen = new Set(known);
  for (const event of events) {
    const keys = event.kind === "live" ? event.numbers.map((number) => liveKey(number, seen, elsewhere, event.repo)) : [event.pr];
    for (const key of keys) seen.add(key);
    for (const key of keys) byPr.set(key, [...(byPr.get(key) ?? []), event]);
  }
  return byPr;
}

/** Where one pull request stands after these of its events. */
function slotsOf(mine: readonly PrEvent[]): Slots {
  const slots: Slots = {};
  const end = mine.findLast((event) => event.kind === "merged" || event.kind === "closed" || event.kind === "watch");
  if (end?.kind === "merged") slots.end = { text: `merged ${end.commit}`, tone: "good" };
  if (end?.kind === "closed") slots.end = { text: "closed without merging", tone: "bad" };
  const live = mine.findLast((event) => event.kind === "live");
  if (live?.kind === "live") slots.live = { text: `live ${live.build}`, tone: "good" };

  const last = mine.findLast((event) => event.kind === "checks" || event.kind === "review");
  const latest = last !== undefined && "head" in last ? last.head : undefined;
  const checks = mine.findLast((event) => event.kind === "checks");
  if (checks?.kind === "checks") {
    // Checks of an older head say which, so they are not taken for the latest one's.
    const at = checks.head === latest ? "" : ` @${checks.head}`;
    slots.checks = checks.pass
      ? { text: `checks ${checks.count}/${checks.count} ✓${at}`, tone: "good" }
      : { text: `checks failed${at}: ${checks.failed}`, tone: "bad" };
  }
  const reviews = new Map<string, Review>();
  for (const event of mine) if (event.kind === "review" && event.head === latest) reviews.set(event.review, event);
  if (reviews.size > 0) slots.codex = codex([...reviews.values()]);
  return slots;
}

/** Codex's reviews of the latest head: `Codex ✓` once both are through, otherwise which said what. */
function codex(reviews: readonly Review[]): PrPart {
  const found = reviews.filter((each) => each.found);
  if (found.length > 0) return { text: `Codex: ${found.map((each) => each.review).join(", ")} found something`, tone: "bad" };
  if (reviews.every((each) => each.outcome === "found nothing" || each.outcome === "done")) {
    return { text: reviews.length > 1 ? "Codex ✓" : `Codex ${reviews[0]!.review} ✓`, tone: "good" };
  }
  return { text: `Codex: ${reviews.map((each) => `${each.review} ${each.outcome}`).join(", ")}`, tone: "plain" };
}

const partsOf = (slots: Slots): PrPart[] => SLOTS.flatMap((slot) => (slots[slot] === undefined ? [] : [slots[slot]]));

/**
 * Where each pull request of `events` stands after them, in the order they first appear there: the checks last said
 * (with their head when an older one's), Codex's reviews of the latest head, merged or closed, and the build it went
 * live with. `before` are the events of the same timeline shown in earlier rows: a pull request seen there says only
 * what changed since. `timeline` is all of them, so a label stays the same in each row: a pull request names its
 * repository when the timeline names more than one, or when the server's own build is said beside a deployment of it.
 */
export function prStates(events: readonly PrEvent[], options: { readonly before?: readonly PrEvent[]; readonly timeline?: readonly PrEvent[] } = {}): PrState[] {
  const earlier = options.before ?? [];
  const timeline = options.timeline ?? [...earlier, ...events];
  const elsewhere = deployedElsewhere(timeline);
  const had = eventsByPr(earlier, [], elsewhere);
  const now = eventsByPr([...earlier, ...events], [], elsewhere);
  const mine = new Set(eventsByPr(events, had.keys(), elsewhere).keys());
  const shown = [...now.keys()].filter((pr) => mine.has(pr));
  const repos = prRepos(timeline);
  const ownLive = timeline.some((event) => event.kind === "live" && event.repo === undefined);
  return shown.map((pr) => {
    const repo = pr.includes("/") ? pr.split("#")[0]!.toLowerCase() : undefined;
    const label = repo !== undefined && (repos.size > 1 || (ownLive && elsewhere.has(repo))) ? pr : `PR #${pr.split("#")[1]}`;
    const after = slotsOf(now.get(pr)!);
    const previous = had.get(pr);
    if (previous === undefined) return { label, parts: fallback(partsOf(after)) };
    const prior = slotsOf(previous);
    const changed = SLOTS.flatMap((slot) => (after[slot] !== undefined && after[slot].text !== prior[slot]?.text ? [after[slot]] : []));
    return { label, parts: fallback(changed.length > 0 ? changed : partsOf(after)) };
  });
}

const fallback = (parts: PrPart[]): PrPart[] => (parts.length > 0 ? parts : [{ text: "watched", tone: "plain" }]);

/** The repositories pull request events name, for `prStates`' labels. */
const prRepos = (events: readonly PrEvent[]): Set<string> =>
  new Set(events.flatMap((event) => (event.kind === "live" ? (event.repo === undefined ? [] : [event.repo]) : [event.pr.split("#")[0]!]).map((repo) => repo.toLowerCase())));

/** The same as one line of text, for the folded row's accessible name and tests. */
export function describePrStates(states: readonly PrState[]): string {
  return states.map((state) => [state.label, ...state.parts.map((part) => part.text)].join(" · ")).join("; ");
}
