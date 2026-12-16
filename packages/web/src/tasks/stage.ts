/**
 * Which step a Task is at (T-918, D-173 ①): one line under its title, the same step on its Board card and as the head
 * of its Map. Derived each time from what the Task already says (status, what it waits on, what it needs first, its
 * pull requests and whether this server's build lists them), so the three places never disagree; nothing is stored.
 *
 * Only steps that happened are drawn, then the one it is at, then `Done` while it is not. The step it is at is read
 * from the Task alone. On the Task page the workroom's own pull request events add what the checks and Codex said of
 * an open pull request's latest head; nothing here guesses that a pull request is ready, who merges it, or that the
 * Task waits on a release.
 */

import type { MessageDto, TaskDto } from "@pier/shared/protocol";

import { parsePrEvent, prStates, type PrEvent } from "../messages/prEvents.ts";
import { elapsed } from "./liveLabels.ts";
import { mergedPrRelease } from "./mergedPrs.ts";
import { splitWaitingPrompt } from "./waitingPrompt.ts";

/** `done` happened; `at` is where the Task is now; `open` is not through but not what it waits on now; `next` is to come. */
export type StageState = "done" | "at" | "open" | "next" | "canceled";

export interface StageLink {
  readonly name: string;
  readonly url: string;
}

export interface StageStep {
  readonly key: string;
  readonly state: StageState;
  /** `Claimed`, `PR #512 · CI/review`, `Merged #502 #505`, `Waiting for your answer`, `Done`… */
  readonly label: string;
  /** What is said of it: `checks fail @1b9af0f: Rails tests`, `in Backlog`, the first line of an outside wait. */
  readonly detail?: string | undefined;
  /** How long it has been at this step, or since the pull request's last event: `12m`. */
  readonly age?: string | undefined;
  /** `bad` needs looking at (failing checks, a finding). */
  readonly tone?: "bad" | "good" | undefined;
  /** The pull requests the step names, to link them. */
  readonly links?: readonly StageLink[] | undefined;
}

export interface TaskStage {
  readonly steps: readonly StageStep[];
  /** The step it is at; none once it is done or canceled with nothing left open. */
  readonly at: StageStep | undefined;
}

/** A pull request event of the workroom and when it was said. */
export interface TimedPrEvent {
  readonly event: PrEvent;
  readonly at: string;
}

/** The pull request events among a workroom's messages, oldest first. */
export function prEventsOf(messages: readonly MessageDto[] | undefined): TimedPrEvent[] {
  return (messages ?? []).flatMap((message) => {
    if (message.kind !== "event" || message.by_server !== true) return [];
    const event = parsePrEvent(message.content);
    return event === undefined ? [] : [{ event, at: message.created_at }];
  });
}

const PR_NAME = /^([^/\s]+\/[^#\s]+)#(\d+)$/;

interface NamedPr {
  readonly key: string;
  readonly repo: string;
  readonly number: number;
  readonly url: string;
}

function namedPrs(task: TaskDto) {
  const merged: NamedPr[] = (task.merged_prs ?? []).map((pr) => ({ key: `${pr.repo.toLowerCase()}#${pr.number}`, repo: pr.repo, number: pr.number, url: pr.url }));
  const seen = new Set(merged.map((pr) => pr.key));
  const open: (NamedPr & { readonly lastEventAt: string })[] = (task.watched_prs ?? []).flatMap(({ pr, last_event_at }) => {
    const match = PR_NAME.exec(pr);
    if (match === null || seen.has(pr.toLowerCase())) return [];
    const [, repo = "", number = ""] = match;
    return [{ key: pr.toLowerCase(), repo, number: Number(number), url: `https://github.com/${repo}/pull/${number}`, lastEventAt: last_event_at }];
  });
  const repos = new Set([...merged, ...open].map((pr) => pr.repo.toLowerCase()));
  const name = (pr: NamedPr): string => (repos.size > 1 ? `${pr.repo}#${pr.number}` : `#${pr.number}`);
  return { merged, open, name };
}

/** What the workroom's events say of one open pull request now: its latest head, the checks and Codex of that head (said as its timeline row says them). */
function openPrDetail(key: string, events: readonly TimedPrEvent[]) {
  const mine = events.filter(({ event }) => event.kind !== "live" && event.pr.toLowerCase() === key);
  if (mine.length === 0) return undefined;
  const state = prStates(mine.map(({ event }) => event))[0];
  if (state === undefined) return undefined;
  const last = mine.findLast(({ event }) => event.kind === "checks" || event.kind === "review")?.event;
  const head = last !== undefined && "head" in last ? last.head : undefined;
  const parts = state.parts.filter((part) => part.text !== "watched");
  return {
    text: [head === undefined ? "" : `@${head}`, ...parts.map((part) => part.text)].filter((each) => each !== "").join(" · "),
    bad: parts.some((part) => part.tone === "bad"),
    lastAt: mine.at(-1)!.at,
  };
}

/** What a waiting Task waits for, said as the Map says it, with whom from the reader's side. */
function waitingLabel(task: TaskDto, me: string): string {
  if (task.waiting_on === "external") return "Waiting outside Pier";
  const who = task.waiting_for;
  const whose = who === null ? "a person's" : who.toLowerCase() === me.toLowerCase() ? "your" : `@${who}'s`;
  return `Waiting for ${whose} ${task.waiting_on === "approval" ? "approval" : "answer"}`;
}

/** The first line of an outside wait, as plain words: the request itself is in the waiting box. */
function outsideHeadline(note: string | null): string | undefined {
  const headline = splitWaitingPrompt(note).headline;
  if (headline === null) return undefined;
  const plain = headline.replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim();
  return plain.length > 80 ? `${plain.slice(0, 79)}…` : plain;
}

function notClaimed(task: TaskDto, needs: readonly string[]): string {
  if (task.status === "backlog") return "in Backlog";
  if (needs.length > 0) return `needs ${needs.join(", ")} first`;
  return task.assignee === null ? "nobody has it" : `@${task.assignee} hasn't started`;
}

/**
 * The steps of a Task as the reader `me` sees them at `now`. `events` are its workroom's pull request events held on
 * the page (`prEventsOf`); without them an open pull request says only how long ago its last event was.
 */
export function taskStage(task: TaskDto, options: { readonly now: number; readonly me: string; readonly events?: readonly TimedPrEvent[] | undefined }): TaskStage {
  const { now, me, events = [] } = options;
  const { merged, open, name } = namedPrs(task);
  const closed = task.status === "done" || task.status === "canceled";
  const needs = closed ? [] : task.depends_on.filter((link) => link.status !== "done").map((link) => link.ref);
  const needsDetail = needs.length === 0 ? undefined : `needs ${needs.join(", ")} first`;
  const steps: StageStep[] = [];

  // Not started (or reopened, which moves it back to To do): what it merged before and any open pull request stay.
  const unstarted = task.status === "backlog" || task.status === "todo";
  // A closed Task is said to have been claimed only when something shows it was worked on.
  if (!unstarted && (!closed || task.workspaces.length > 0 || merged.length > 0 || open.length > 0)) steps.push({ key: "claimed", state: "done", label: "Claimed" });

  if (merged.length > 0) {
    steps.push({ key: "merged", state: "done", label: `Merged ${merged.map(name).join(" ")}`, links: merged.map((pr) => ({ name: name(pr), url: pr.url })) });
    const { allOnServer, allUnlisted, unlistedCount } = mergedPrRelease(task.merged_prs ?? []);
    if (allOnServer) steps.push({ key: "live", state: "done", label: "Live" });
    else if (unlistedCount > 0) {
      // Which of them, when not all: the others may be listed, or in a repository whose release is not known.
      const unlisted = (task.merged_prs ?? []).flatMap((pr, index) => (pr.deployed === false ? [merged[index]!] : []));
      steps.push({
        key: "live",
        state: "open",
        label: allUnlisted ? "Not listed in this build" : `${unlisted.map(name).join(" ")} not listed in this build`,
        links: allUnlisted ? undefined : unlisted.map((pr) => ({ name: name(pr), url: pr.url })),
      });
    }
  }

  const waiting = task.status === "waiting";
  for (const pr of open) {
    const said = openPrDetail(pr.key, events);
    const lastAt = said !== undefined && said.lastAt > pr.lastEventAt ? said.lastAt : pr.lastEventAt;
    const age = elapsed(lastAt, now);
    steps.push({
      key: `pr:${pr.key}`,
      // Another wait is what the Task waits on now; the pull request stays open beside it.
      state: waiting || closed || unstarted ? "open" : "at",
      label: `PR ${name(pr)} · CI/review`,
      detail: said?.text === "" ? undefined : said?.text,
      age: age === undefined ? undefined : `last event ${age} ago`,
      tone: said?.bad ? "bad" : undefined,
      links: [{ name: name(pr), url: pr.url }],
    });
  }

  if (unstarted) steps.push({ key: "claimed", state: "at", label: "Not claimed", detail: notClaimed(task, needs) });
  else if (waiting) {
    steps.push({
      key: "waiting",
      state: "at",
      label: waitingLabel(task, me),
      detail: [task.waiting_on === "external" ? outsideHeadline(task.waiting_note) : undefined, needsDetail].filter((each) => each !== undefined).join(" · ") || undefined,
      age: elapsed(task.waiting_since, now),
    });
  } else if (task.status === "in_progress") {
    const prAt = steps.find((step) => step.state === "at");
    if (prAt === undefined) steps.push({ key: "working", state: "at", label: "Working", detail: needsDetail });
  }

  if (task.status === "done") steps.push({ key: "done", state: "done", label: "Done" });
  else if (task.status === "canceled") steps.push({ key: "canceled", state: "canceled", label: "Canceled" });
  else steps.push({ key: "done", state: "next", label: "Done" });

  return { steps, at: steps.find((step) => step.state === "at") };
}

/** The step a Board card adds to its other rows (who it waits on and for how long are on the card already): its pull requests, while it is open. */
export function boardStageStep(stage: TaskStage, status: TaskDto["status"]): StageStep | undefined {
  if (status === "done" || status === "canceled") return undefined;
  const pr = stage.steps.find((step) => step.key.startsWith("pr:"));
  if (pr !== undefined) {
    const more = stage.steps.filter((step) => step.key.startsWith("pr:")).length - 1;
    return more === 0 ? pr : { ...pr, label: `${pr.label} +${more}` };
  }
  return stage.steps.find((step) => step.key === "merged");
}

/** The whole line as text, for its accessible name and tests: `Claimed ✓ · PR #512 · CI/review (now): checks fail… · Done`. */
export function describeStage(stage: TaskStage): string {
  return stage.steps
    .map((step) => {
      const mark = step.state === "done" ? " ✓" : step.state === "at" ? " (now)" : "";
      const said = [step.detail, step.age].filter((each) => each !== undefined).join(", ");
      return `${step.label}${mark}${said === "" ? "" : `: ${said}`}`;
    })
    .join(" → ");
}
