/**
 * `pier debug trace`: the wake records (T-18), for the owner and for agents as far as they may see (T-408). With a
 * message, what that message led to, oldest first: whom it woke, why someone waited, which Run it was handed to
 * and how that Run's turns went. Without one, the latest records, newest first, by agent or Run.
 *
 * A message is looked up through `GET /api/refs`, which reads nothing as read: looking does not move where the
 * reader has read to.
 */


import {
  REFS_PATH,
  UUID_PATTERN,
  namesMessage,
  type MessageTraceResponse,
  type RefsResponse,
  type WakeTraceDto,
  type WakeTracesResponse,
} from "@pier/shared/protocol";

import { UsageError, type Client } from "./api.ts";
import { parseArgs } from "./arguments.ts";

/** How long the server keeps the records: wakeTraces.ts TRACE_RETENTION_MS. */
const KEPT = "Records are kept for 7 days";

export interface TraceContext {
  readonly client: Client;
  readonly show: <T>(response: T, asText: (response: T) => string) => void;
}

/** What a message led to, with how the reader named it. */
export interface NamedMessageTrace extends MessageTraceResponse {
  readonly ref: string;
}

export async function trace({ client, show }: TraceContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { agent: { type: "string" }, run: { type: "string" }, limit: { type: "string" }, before: { type: "string" } },
  });
  if (positionals.length > 1) throw new UsageError("Name at most one message: pier debug trace '#dev:12'.");
  const [named] = positionals;
  if (named !== undefined) {
    if (!namesMessage(named)) {
      throw new UsageError(`Name a message as <conversation>:<n>, such as '#dev:12', T-42:5 or @bob:7, not "${named}". Without one: the latest records.`);
    }
    if (Object.values(values).some((value) => value !== undefined)) {
      throw new UsageError("A message's trace takes no options: --agent, --run, --limit and --before are for the latest records.");
    }
    const refs = await client.get<RefsResponse>(`${REFS_PATH}?${new URLSearchParams({ ref: named, offset: "0", limit: "1" })}`);
    if (refs.message === undefined) throw new Error(`The server named no message for ${named}.`);
    const found = await client.get<MessageTraceResponse>(`/api/debug/messages/${refs.message.id}/trace`);
    show({ ref: refs.ref, ...found } satisfies NamedMessageTrace, formatMessageTrace);
    return 0;
  }
  if (values.run !== undefined && !UUID_PATTERN.test(values.run)) throw new UsageError("--run takes a Run's id, as pier runs lists them.");
  if (values.limit !== undefined && (!/^[1-9]\d{0,2}$/.test(values.limit) || Number(values.limit) > 500)) {
    throw new UsageError("--limit takes a number from 1 to 500.");
  }
  const query = new URLSearchParams({
    ...(values.agent === undefined ? {} : { agent: values.agent.replace(/^@/u, "") }),
    ...(values.run === undefined ? {} : { run_id: values.run }),
    ...(values.before === undefined ? {} : { before: values.before }),
    limit: values.limit ?? "30",
  });
  show(await client.get<WakeTracesResponse>(`/api/debug/traces?${query}`), formatTraces);
  return 0;
}

/** `2026-12-12 14:44:03`, in UTC. */
const when = (iso: string): string => `${iso.slice(0, 10)} ${iso.slice(11, 19)}`;

/** The detail as `key=value`, in the order it came. */
const detailText = (detail: Readonly<Record<string, unknown>>): string =>
  Object.entries(detail)
    .map(([key, value]) => `${key}=${typeof value === "string" || typeof value === "number" || typeof value === "boolean" ? String(value) : JSON.stringify(value)}`)
    .join(" ");

/** One record on one line: when, whom, what and why, where, and what Run. */
export function formatTraceLine(record: WakeTraceDto): string {
  const what = [record.step, record.reason, record.turn_seq === null ? null : `turn ${record.turn_seq}`].filter((part) => part !== null).join(" ");
  const parts = [
    when(record.at),
    record.agent_handle === null ? "-" : `@${record.agent_handle}`,
    what,
    record.conversation_target ?? (record.conversation_id === null ? "-" : record.conversation_id),
    record.run_id === null ? null : `run ${record.run_id}`,
    record.delivery_seq === null ? null : `delivery ${record.delivery_seq}`,
    detailText(record.detail) || null,
  ];
  return parts.filter((part) => part !== null).join("  ");
}

export function formatMessageTrace({ ref, traces }: NamedMessageTrace): string {
  if (traces.length === 0) {
    return `Nothing was recorded of ${ref}. ${KEPT}, and you see only those of conversations you may see: no record does not mean nobody was woken. pier debug report --about ${ref} says how it stands for you.`;
  }
  return [`What ${ref} led to, oldest first (UTC):`, ...traces.map(formatTraceLine), "", `${KEPT}. A Run's transcript: pier runs logs <run id> (the owner and admin agents).`].join("\n");
}

export function formatTraces({ traces, next_before: next }: WakeTracesResponse): string {
  if (traces.length === 0) return `No records. ${KEPT}, and you see only those of conversations you may see.`;
  return [
    "The latest records, newest first (UTC):",
    ...traces.map(formatTraceLine),
    ...(next === null ? [] : ["", `Older: pier debug trace --before ${next} (with the same --agent or --run)`]),
  ].join("\n");
}
