/**
 * CLI commands and plain-text formatters for identity-free `pier discuss` and `pier task review` panels (T-1229).
 */

import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";

import {
  formatMinute as minute,
  formatNotWoken,
  QUOTE_GUTTER,
  type DiscussRequestBody,
  type LivePanelRunDto,
  type PanelDto,
  type PanelResponse,
  type TaskActivePanelDto,
  type TaskReviewRequestBody,
} from "@pier/shared/protocol";

import { answerLost, UsageError, type Client } from "./api.ts";
import { conversationTarget } from "./arguments.ts";
import { formatRunActivity, table } from "./format.ts";

export interface PanelCliContext {
  readonly client: Client;
  readonly show: <T>(response: T, asText: (response: T) => string) => void;
}

const EXIT = { done: 0, failed: 1 } as const;

const gutter = (text: string): string =>
  text
    .split("\n")
    .map((line) => QUOTE_GUTTER + line)
    .join("\n");

async function postWithIdempotentRetry<T>(client: Client, path: string, body: Record<string, unknown>): Promise<T> {
  try {
    return await client.post<T>(path, body);
  } catch (error) {
    if (!answerLost(error)) throw error;
    return client.post<T>(path, body);
  }
}

async function waitForPanel(client: Client, initial: PanelResponse): Promise<PanelResponse> {
  let current = initial;
  while (current.panel.status === "running") {
    // oxlint-disable-next-line no-await-in-loop -- Sequential long-poll until the server settles the panel.
    current = await client.get<PanelResponse>(`/api/panels/${encodeURIComponent(current.panel.id)}?wait=25`);
  }
  return current;
}

export async function discussCommand({ client, show }: PanelCliContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      wait: { type: "boolean", default: false },
    },
  });
  const rawTarget = positionals[0];
  if (rawTarget === undefined || rawTarget === "" || positionals.length > 1) {
    throw new UsageError("Name one existing channel message: pier discuss '#general:12' [--wait].");
  }
  const target = conversationTarget(rawTarget);
  if (!target.includes(":") || target.startsWith("@") || /^[TD]-\d+:/i.test(target)) {
    throw new UsageError(
      "pier discuss takes an existing channel message target such as '#general:12', not a top-level channel, DM, Task, or Doc.",
    );
  }

  const body: DiscussRequestBody = { idempotency_key: randomUUID() };
  let response = await postWithIdempotentRetry<PanelResponse>(
    client,
    `/api/conversations/${encodeURIComponent(target)}/discuss`,
    body as Record<string, unknown>,
  );
  if (values.wait) response = await waitForPanel(client, response);
  show(response, formatPanelResponse);
  return values.wait && response.panel.status !== "completed" ? EXIT.failed : EXIT.done;
}

export async function taskReviewCommand({ client, show }: PanelCliContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      plan: { type: "string" },
      repo: { type: "string" },
      commit: { type: "string" },
      pr: { type: "string" },
      wait: { type: "boolean", default: false },
    },
  });
  const reference = positionals[0];
  if (reference === undefined || !/^(T-\d+|[0-9a-f-]{36})$/i.test(reference) || positionals.length > 1) {
    throw new UsageError(
      "Name one Task: pier task review T-<n> [--plan <T-n:seq|D-m>] [--repo <name|path>] [--commit <sha>] [--pr <n>] [--wait].",
    );
  }
  if (values.plan !== undefined && (values.repo !== undefined || values.commit !== undefined || values.pr !== undefined)) {
    throw new UsageError("--plan reviews a plan message or Doc; do not combine it with --repo, --commit, or --pr.");
  }
  if (values.commit !== undefined && values.pr !== undefined) {
    throw new UsageError("Use --commit <sha> or --pr <number>, not both.");
  }
  let prNumber: number | undefined;
  if (values.pr !== undefined) {
    const cleaned = values.pr.replace(/^#/, "");
    if (!/^[1-9]\d{0,8}$/.test(cleaned)) {
      throw new UsageError(`--pr takes a pull request number, not "${values.pr}".`);
    }
    prNumber = Number(cleaned);
  }

  const body: TaskReviewRequestBody = {
    idempotency_key: randomUUID(),
    ...(values.plan === undefined ? {} : { plan: values.plan.trim() }),
    ...(values.repo === undefined ? {} : { repo: values.repo.trim() }),
    ...(values.commit === undefined ? {} : { commit: values.commit.trim() }),
    ...(prNumber === undefined ? {} : { pr: prNumber }),
  };

  const refPath = /^T-\d+$/i.test(reference) ? reference.toUpperCase() : reference;
  let response = await postWithIdempotentRetry<PanelResponse>(
    client,
    `/api/tasks/${encodeURIComponent(refPath)}/review`,
    body as Record<string, unknown>,
  );
  if (values.wait) response = await waitForPanel(client, response);
  show(response, formatPanelResponse);
  return values.wait && response.panel.status !== "completed" ? EXIT.failed : EXIT.done;
}

function describePanelSubject(panel: PanelDto): string {
  const s = panel.subject;
  if (s.kind === "message") return s.source_target;
  if (s.kind === "plan_doc") return `${s.doc_ref} v${s.doc_version}`;
  if (s.kind === "plan_message") return s.source_ref;
  const range = `${s.base_commit.slice(0, 7)}..${s.head_commit.slice(0, 7)}`;
  return `${s.repo}${s.pr_number == null ? "" : `#${s.pr_number}`} (${range}${s.base_ref == null ? "" : ` vs ${s.base_ref}`})`;
}

export function formatPanelResponse({ panel, replayed }: PanelResponse): string {
  const label = panel.kind === "discuss" ? "Discussion panel" : "Task review panel";
  const subject = describePanelSubject(panel);
  const place = panel.task_ref ?? panel.conversation.target;
  const lines: string[] = [
    `${label} ${panel.id}${replayed === true ? " (replayed)" : ""}: ${panel.status}${panel.verdict === undefined ? "" : ` (${panel.verdict})`}`,
    `  target      ${place}`,
    `  subject     ${subject}`,
  ];

  for (const model of panel.models) {
    const which = model.model === null ? model.runtime : `${model.runtime} (${model.model})`;
    const where = model.runner_name === null ? "" : ` on ${model.runner_name}`;
    const detail =
      model.status === "completed"
        ? model.position ?? "answered"
        : model.reason == null
          ? model.status
          : `${model.status}: ${model.reason}`;
    lines.push(`  model       ${which}${where} — ${detail}`);
    if (panel.status !== "running" && model.status === "completed" && model.body != null) {
      lines.push(gutter(model.body));
    }
  }

  if (panel.status === "running") {
    lines.push(
      panel.kind === "review"
        ? `Pier posts one advisory review card in ${place} when it finishes and wakes whoever has the Task. End your turn if you are waiting for it, or pass --wait.`
        : `Pier posts one discussion card in ${place} when all invited models finish (deadline ${minute(panel.deadline_at)}).`,
    );
    return lines.join("\n");
  }

  if (panel.message_seq !== null) {
    lines.push(`  posted      ${place}:${panel.message_seq}`);
  }
  if ((panel.open_findings?.length ?? 0) > 0) {
    lines.push("  open findings");
    for (const f of panel.open_findings!) {
      lines.push(`    ${f.id}  ${f.summary}${f.repro == null ? "" : ` (repro: ${f.repro})`}`);
    }
  }
  if ((panel.resolved_findings?.length ?? 0) > 0) {
    lines.push(`  resolved    ${panel.resolved_findings!.map((f) => f.id).join(", ")}`);
  }
  if (panel.not_woken !== undefined) {
    lines.push(formatNotWoken(panel.not_woken));
  }
  return lines.join("\n");
}

export function formatLivePanelRuns(panels: readonly LivePanelRunDto[] | undefined, now: Date): string[] {
  if (panels === undefined || panels.length === 0) return [];
  const rows = table(
    panels.map((run) => [
      `panel:${run.runtime}`,
      run.kind,
      run.conversation === null ? "(a conversation you cannot see)" : `in ${run.task_ref ?? run.conversation.target}`,
      `on ${run.runner_name}`,
      `since ${minute(run.started_at)}`,
      run.id,
    ]),
  ).split("\n");
  const rendered = panels.flatMap((run, index) => {
    const activity =
      run.conversation === null
        ? undefined
        : formatRunActivity({ status: "running", activity: run.activity, last_activity_at: run.last_activity_at }, now);
    return [rows[index] ?? "", ...(activity === undefined ? [] : [`  ${activity}`])];
  });
  return ["", "Headless panels:", ...rendered];
}

export function formatTaskActivePanel(panel: TaskActivePanelDto | null | undefined): string[] {
  if (panel === null || panel === undefined) return [];
  return [
    `  review      headless ${panel.runtime} review running since ${minute(panel.started_at)}${panel.trigger === "pr" ? " (auto review=pr)" : ""} (${panel.id})`,
  ];
}
