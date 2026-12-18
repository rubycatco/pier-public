/**
 * `pier debug report` on this machine (T-62; `@pier/shared/protocol`'s debugReport.ts says what a report is for
 * and what it may hold). The server gives what it knows of the agent; the daemon adds the versions (its own, and
 * fields picked from the server's `/api/version`), the Run's runtime session where that may be named, and the codes of
 * what went wrong in the agent's Runs here, kept in memory per agent (debugLog.ts). The whole is held to 64 KB
 * (`DEBUG_REPORT_BYTE_LIMIT`): past that, entries are dropped from the end of the longest list and it is marked
 * `truncated`.
 *
 * A report holds no free text at all, not even the agent's own words: a description may repeat what the agent
 * read in a direct conversation, and no pattern tells that from any other sentence. The agent says what went
 * wrong in the message it posts the report with, once it knows who will read it.
 */

import {
  DEBUG_REPORT_BYTE_LIMIT,
  DEBUG_REPORT_FORMAT,
  DEBUG_REPORT_FORMAT_VERSION,
  DEBUG_REPORT_PATH,
  type ApiErrorResponse,
  type DebugReport,
  type DebugServerVersion,
  type ServerDebugReport,
} from "@pier/shared/protocol";

import { json, type LocalRequest, type ProxyAnswer } from "../proxy/runProxy.ts";
import type { DebugLogView } from "./debugLog.ts";

/** Refusals of the server that answer what the agent asked about: given back to it rather than reported. */
const ABOUT_REFUSALS: ReadonlySet<string> = new Set(["INVALID_REQUEST", "CONVERSATION_NOT_FOUND", "TASK_NOT_FOUND"]);
const VERSION_TIMEOUT_MS = 3_000;

export interface DebugReportOptions {
  readonly log: DebugLogView;
  /** This daemon's version (its package's). */
  readonly daemonVersion: string;
  readonly serverUrl: string;
  /** The runtime session the Run has open now, if any. */
  readonly sessionOf?: (runId: string) => string | undefined;
  readonly now?: () => Date;
  /** What the server's `/api/version` says; by default it is asked. Rejects when it cannot be asked. */
  readonly serverVersion?: () => Promise<unknown>;
}

/** Answers `POST /local/debug/report` for the Run that asks. */
export async function answerDebugReport(request: LocalRequest, options: DebugReportOptions): Promise<ProxyAnswer> {
  const asked = (request.body ?? {}) as Record<string, unknown>;
  if (typeof asked !== "object" || Object.keys(asked).some((key) => key !== "about") || (asked.about !== undefined && typeof asked.about !== "string")) {
    return json(400, refusal("INVALID_REQUEST", "Send { about? } and nothing else: a report holds no words, so that it may be posted anywhere."));
  }
  const run = await options.log.run(request.runId);
  const now = options.now ?? (() => new Date());

  const [fromServer, version] = await Promise.all([
    request.asRun("POST", DEBUG_REPORT_PATH, asked.about === undefined ? {} : { about: asked.about }),
    serverVersion(options),
  ]);
  let server: ServerDebugReport | undefined;
  let serverPart = "ok";
  const answer = parsed(fromServer.body);
  if (fromServer.status === 200 && answer !== undefined) {
    server = answer as ServerDebugReport;
  } else {
    const code = (answer as Partial<ApiErrorResponse> | undefined)?.error?.code;
    // The agent named something it cannot see, or nothing at all: it is told so, as by any other command.
    if (asked.about !== undefined && code !== undefined && ABOUT_REFUSALS.has(code)) return fromServer;
    serverPart = code === "SERVER_UNREACHABLE" ? "server_unreachable" : typeof code === "string" && /^[A-Z_]{1,40}$/.test(code) ? code : `http_${fromServer.status}`;
  }

  const handle = run?.handle ?? server?.agent.slice(1);
  const sessionShown = server?.current_run?.id !== null && server?.current_run?.id !== undefined;
  const report: DebugReport = {
    format: DEBUG_REPORT_FORMAT,
    format_version: DEBUG_REPORT_FORMAT_VERSION,
    generated_at: now().toISOString(),
    versions: { server: version, daemon: options.daemonVersion, node: process.version, runtime: run?.runtime ?? "unknown" },
    runtime_session: sessionShown ? (options.sessionOf?.(request.runId) ?? null) : null,
    errors: handle === undefined ? [] : await options.log.errorsOf(handle),
    server_part: serverPart,
    truncated: false,
    ...(server === undefined
      ? {}
      : {
          agent: server.agent,
          current_run: server.current_run,
          runs: server.runs,
          wakes: server.wakes,
          traces: server.traces,
          about: server.about,
        }),
  };
  return { status: 200, body: withinLimit(report) };
}

const refusal = (code: "INVALID_REQUEST", message: string): ApiErrorResponse => ({ error: { code, message } });

function parsed(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** What the server says of its version, picked field by field; null when it cannot be asked. */
async function serverVersion(options: DebugReportOptions): Promise<DebugServerVersion | null> {
  let said: unknown;
  try {
    said = await (options.serverVersion ?? (() => askVersion(options.serverUrl)))();
  } catch {
    return null;
  }
  if (typeof said !== "object" || said === null) return null;
  const { version, commit, built_at: builtAt, api_majors: majors } = said as Record<string, unknown>;
  return {
    version: typeof version === "string" && /^[0-9A-Za-z.+_-]{1,64}$/.test(version) ? version : null,
    commit: typeof commit === "string" && /^[0-9a-f]{7,64}$/.test(commit) ? commit : null,
    built_at: typeof builtAt === "string" && !Number.isNaN(Date.parse(builtAt)) ? new Date(builtAt).toISOString() : null,
    api_majors: Array.isArray(majors) ? majors.filter((major): major is number => Number.isInteger(major)).slice(0, 10) : [],
  };
}

async function askVersion(serverUrl: string): Promise<unknown> {
  const response = await fetch(new URL("/api/version", serverUrl), { signal: AbortSignal.timeout(VERSION_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

const text = (value: DebugReport): string => JSON.stringify(value, null, 2);

/** The report as JSON within `DEBUG_REPORT_BYTE_LIMIT`: the last records of the longest list go first, one by one. */
export function withinLimit(report: DebugReport, limit = DEBUG_REPORT_BYTE_LIMIT): string {
  let current = report;
  let body = text(current);
  while (Buffer.byteLength(body) > limit) {
    const lists = {
      traces: current.traces ?? [],
      errors: current.errors,
      runs: current.runs ?? [],
      wakes: current.wakes ?? [],
      about_traces: current.about?.kind === "message" ? current.about.traces : [],
    };
    const [longest, items] = Object.entries(lists).toSorted(([, a], [, b]) => b.length - a.length)[0] ?? ["", []];
    if (items.length === 0) return body;
    // `about.traces` is oldest first, the rest newest first: what goes is the last of each.
    if (longest === "about_traces" && current.about?.kind === "message") {
      current = { ...current, about: { ...current.about, traces: current.about.traces.slice(0, -1) }, truncated: true };
    } else {
      current = { ...current, [longest]: items.slice(0, -1), truncated: true };
    }
    body = text(current);
  }
  return body;
}
