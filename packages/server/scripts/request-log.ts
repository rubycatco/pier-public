// The weekly count of refused and failed requests, from the server's own log lines (src/slowOperations.ts).
//
//   node packages/server/scripts/request-log.ts --app <fly app> [--since <ISO>] [--until <ISO>]
//   fly logs -a <fly app> --no-tail --json | node packages/server/scripts/request-log.ts --input -
//
// With no --input it pages Fly's logs API (the one `fly logs` uses, about 7 days kept) for the window, by the token
// of FLY_API_TOKEN or `fly auth token`. The window defaults to the 7 days up to now, in UTC. Prints Markdown with codes,
// route templates and counts only: the log lines hold no paths, names or text, so neither does the report.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";

/** One log entry: when, and the text the server printed. */
export interface Entry {
  readonly id?: string;
  readonly timestamp: string;
  readonly message: string;
}

/** A refused or failed request's line, as the server writes it. */
export interface RequestLine {
  readonly event: "rejected" | "failed";
  readonly commit: string | null;
  readonly method: string;
  readonly route: string;
  readonly status: number;
  readonly code: string | null;
  readonly caller: string;
  readonly sqlstate?: string;
  readonly constraint?: string;
  readonly error?: string;
  readonly duration_ms: number;
}

/**
 * Refusals that are the system working as designed: the caller is told what to read or do, and the next try succeeds.
 * Every other 4xx is the caller hitting a wall. Kept here, not in the log line, so it changes without a deploy.
 */
export const EXPECTED_GATES: readonly string[] = ["UNSEEN_MESSAGES", "UNREAD_COMMENTS", "PR_NOT_MERGED"];

/** `fly logs --json` prints one indented JSON object after another; the logs API gives `{ data: [{ attributes }] }` pages. */
export function parseEntries(text: string): Entry[] {
  const entries: Entry[] = [];
  let depth = 0;
  let start = -1;
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i += 1;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0) entries.push(...entriesOf(JSON.parse(text.slice(start, i + 1)) as unknown));
    }
  }
  return entries;
}

function entriesOf(value: unknown): Entry[] {
  if (value === null || typeof value !== "object") return [];
  const record = value as { data?: unknown; attributes?: unknown; id?: unknown; timestamp?: unknown; message?: unknown };
  if (Array.isArray(record.data)) return record.data.flatMap(entriesOf);
  if (record.attributes !== undefined) {
    const [entry] = entriesOf(record.attributes);
    return entry === undefined ? [] : [{ ...entry, ...(typeof record.id === "string" ? { id: record.id } : {}) }];
  }
  if (typeof record.timestamp !== "string" || typeof record.message !== "string") return [];
  return [{ timestamp: record.timestamp, message: record.message }];
}

/** The server's refusal and failure lines among the entries; any other line (slow ones, older formats) is not one. */
export function requestLines(entries: readonly Entry[]): RequestLine[] {
  const lines: RequestLine[] = [];
  for (const { message } of entries) {
    const at = message.indexOf('{"event":"');
    if (at < 0) continue;
    try {
      const line = JSON.parse(message.slice(at)) as Partial<RequestLine>;
      if ((line.event === "rejected" || line.event === "failed") && typeof line.route === "string" && typeof line.status === "number") {
        lines.push(line as RequestLine);
      }
    } catch {
      // Not one of the server's lines.
    }
  }
  return lines;
}

export interface Window {
  readonly since: Date;
  readonly until: Date;
}

/** Stretches of the window with no log entry at all for longer than `gapHours`: nothing is known of them. */
export function uncovered(entries: readonly Entry[], { since, until }: Window, gapHours: number): Array<readonly [string, string]> {
  const times = entries.map((entry) => Date.parse(entry.timestamp)).filter((t) => t >= +since && t < +until).toSorted((a, b) => a - b);
  const gaps: Array<readonly [string, string]> = [];
  let last = +since;
  for (const t of [...times, +until]) {
    if (t - last > gapHours * 3_600_000) gaps.push([new Date(last).toISOString(), new Date(t).toISOString()]);
    last = t;
  }
  return gaps;
}

const count = <T>(items: readonly T[], key: (item: T) => string): Array<readonly [string, number]> => {
  const counts = new Map<string, number>();
  for (const item of items) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1);
  return [...counts].toSorted((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
};

const table = (header: string, rows: ReadonlyArray<readonly [string, number]>, limit = 20): string[] =>
  rows.length === 0 ? ["(none)"] : [`| ${header} | count |`, "|---|---:|", ...rows.slice(0, limit).map(([key, n]) => `| ${key} | ${n} |`)];

const routeCode = (line: RequestLine) => `${line.method} ${line.route} · ${line.code ?? `HTTP ${line.status}`}`;

/** The weekly report in Markdown. */
export function report(entries: readonly Entry[], window: Window, gapHours = 2): string {
  const inWindow = entries.filter((entry) => {
    const t = Date.parse(entry.timestamp);
    return t >= +window.since && t < +window.until;
  });
  const lines = requestLines(inWindow);
  const refused = lines.filter((line) => line.event === "rejected");
  const agents = refused.filter((line) => line.caller === "agent");
  const gate = (line: RequestLine) => line.code !== null && EXPECTED_GATES.includes(line.code);
  const walls = agents.filter((line) => !gate(line));
  const failed = lines.filter((line) => line.event === "failed");
  const gaps = uncovered(inWindow, window, gapHours);
  const times = inWindow.map((entry) => entry.timestamp).toSorted();
  return [
    `# Refused and failed requests, ${window.since.toISOString()} – ${window.until.toISOString()}`,
    "",
    `Log entries read: ${inWindow.length} (first ${times[0] ?? "-"}, last ${times.at(-1) ?? "-"}).`,
    gaps.length === 0
      ? `No stretch over ${gapHours} h without any log entry.`
      : `No log entry at all for over ${gapHours} h (quiet, or not kept; nothing is known of them): ${gaps.map(([a, b]) => `${a} – ${b}`).join("; ")}.`,
    `Refused: ${refused.length} (agent ${agents.length}: expected gates ${agents.length - walls.length}, walls ${walls.length}). Failed (5xx): ${failed.length}.`,
    "",
    `## Agents hitting walls, by code`,
    ...table("code", count(walls, (line) => line.code ?? `HTTP ${line.status}`)),
    "",
    `## Agents hitting walls, by route and code (top 20)`,
    ...table("route · code", count(walls, routeCode)),
    "",
    `## Agents at expected gates (${EXPECTED_GATES.join(", ")})`,
    ...table("route · code", count(agents.filter(gate), routeCode)),
    "",
    `## People refused, by route and code (top 20)`,
    ...table("route · code", count(refused.filter((line) => line.caller === "person"), routeCode)),
    "",
    `## All refusals by caller`,
    ...table("caller", count(refused, (line) => line.caller)),
    "",
    `## Failures, by route, code and SQLSTATE`,
    ...table("route · code · sqlstate", count(failed, (line) => `${routeCode(line)} · ${line.sqlstate ?? "-"}${line.constraint ? ` (${line.constraint})` : ""}`)),
    "",
    `## By deployed commit (refused / failed)`,
    ...(() => {
      const commits = count(lines, (line) => line.commit ?? "unknown");
      if (commits.length === 0) return ["(none)"];
      return ["| commit | refused | failed |", "|---|---:|---:|", ...commits.map(([commit]) => {
        const of = lines.filter((line) => (line.commit ?? "unknown") === commit);
        return `| ${commit} | ${of.filter((line) => line.event === "rejected").length} | ${of.filter((line) => line.event === "failed").length} |`;
      })];
    })(),
    "",
  ].join("\n");
}

/**
 * The Authorization header for a Fly token. Tokens from `fly tokens create` carry their own `FlyV1 ` scheme; a bare
 * macaroon (`fm1_`, `fm2_`, as `fly auth token` prints) gets it; anything else is an older access token, sent as Bearer.
 */
export function flyAuthorization(token: string): string {
  const trimmed = token.trim();
  if (/^(FlyV1|Bearer) /.test(trimmed)) return trimmed;
  return /^fm\d_/.test(trimmed) ? `FlyV1 ${trimmed}` : `Bearer ${trimmed}`;
}

/** Pages Fly's logs API over the window, an hour at a time, a few hours at once. */
async function fetchWindow(app: string, authorization: string, { since, until }: Window): Promise<{ entries: Entry[]; failedHours: string[] }> {
  const hours: Array<readonly [number, number]> = [];
  for (let t = +since; t < +until; t += 3_600_000) hours.push([t, Math.min(t + 3_600_000, +until)]);
  const entries = new Map<string, Entry>();
  const failedHours: string[] = [];
  const fetchHour = async ([from, to]: readonly [number, number]) => {
    let cursor = BigInt(from) * 1_000_000n;
    for (let page = 0; page < 10_000; page += 1) {
      const url = `https://api.fly.io/api/v1/apps/${encodeURIComponent(app)}/logs?next_token=${cursor}`;
      let response: Response | undefined;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        response = await fetch(url, { headers: { authorization } }).catch(() => undefined);
        if (response?.ok) break;
        // A refused token refuses every hour alike: stop rather than print an empty report.
        if (response?.status === 401 || response?.status === 403) throw new Error(`Fly refused the token (HTTP ${response.status}).`);
        await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
      }
      if (!response?.ok) {
        failedHours.push(new Date(from).toISOString());
        return;
      }
      const body = (await response.json()) as { data?: unknown[]; meta?: { next_token?: string } };
      const got = entriesOf(body);
      for (const entry of got) if (Date.parse(entry.timestamp) < to) entries.set(entry.id ?? `${entry.timestamp} ${entry.message}`, entry);
      const next = body.meta?.next_token;
      const last = got.at(-1);
      if (got.length < 100 || next === undefined || last === undefined || Date.parse(last.timestamp) >= to || BigInt(next) <= cursor) return;
      cursor = BigInt(next);
    }
  };
  const queue = [...hours];
  await Promise.all(Array.from({ length: 6 }, async () => {
    for (let hour = queue.shift(); hour !== undefined; hour = queue.shift()) await fetchHour(hour);
  }));
  return { entries: [...entries.values()], failedHours: failedHours.toSorted() };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      since: { type: "string" }, until: { type: "string" }, app: { type: "string", default: process.env.FLY_APP },
      input: { type: "string" }, "gap-hours": { type: "string", default: "2" },
    },
  });
  const until = values.until === undefined ? new Date() : new Date(values.until);
  const since = values.since === undefined ? new Date(+until - 7 * 86_400_000) : new Date(values.since);
  if (Number.isNaN(+since) || Number.isNaN(+until) || since >= until) throw new Error("--since and --until must be ISO times, since before until.");
  const window = { since, until };
  const gapHours = Number(values["gap-hours"]);
  if (values.input !== undefined) {
    process.stdout.write(report(parseEntries(readFileSync(values.input === "-" ? 0 : values.input, "utf8")), window, gapHours));
    return;
  }
  if (values.app === undefined) throw new Error("Name the Fly app: --app <name>, or FLY_APP.");
  const token = process.env.FLY_API_TOKEN ?? execFileSync("fly", ["auth", "token"], { encoding: "utf8" }).trim().split("\n").at(-1)!;
  const { entries, failedHours } = await fetchWindow(values.app, flyAuthorization(token), window);
  process.stdout.write(report(entries, window, gapHours));
  if (failedHours.length > 0) process.stdout.write(`\nCould not read these hours from Fly: ${failedHours.join(", ")}.\n`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error: unknown) => {
    console.error((error as Error).message);
    process.exitCode = 1;
  });
}
