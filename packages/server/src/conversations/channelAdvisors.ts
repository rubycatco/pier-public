/**
 * A channel's advisors (T-1386): the models `pier consult` asks for agents working there, the first by default. Only
 * the owner sets them (`PATCH /api/channels/:name` with `advisors`): they decide which model answers and whose account
 * it spends. An empty list, as every channel has to begin with, leaves `pier consult` refused there.
 *
 * The whole list is set at once, in order. An advisor keeps its id while it is renamed or changed, so the server can
 * tell its earlier answers apart from another advisor's; one given without an id, or with an id the channel does not
 * have, is new. One given without a name is named for its runtime and model (`claude`, `codex-astra`). The change is
 * recorded in the channel as a rename is, under the channel's lock and before its row is written.
 */

import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import type { ChannelAdvisorDto, ChannelAdvisorInput, ChannelAdvisorsResponse, IsolatedPanelRuntime, MessageDto } from "@pier/shared/protocol";

import { requireOwner } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { lockConversationsInOrder } from "../db/locks.ts";
import { conversations } from "../db/schema.ts";
import { InvalidRequestError } from "../errors.ts";
import { channelNamed, isRootOfConversation, root, visibleTo } from "./access.ts";
import { holdCaller, recordChannelChange } from "./channelAdmin.ts";

const NAME_LENGTH = 24;
/** Words of a model's name that say only which family it is, so they make no name of their own. */
const FAMILY_WORDS = new Set(["claude", "codex", "gpt", "openai", "anthropic", "latest", "preview"]);

/** The name an advisor gets when none is given: its runtime, and the last word of its model that says which one. */
export function advisorBaseName(runtime: string, model: string | null): string {
  const word =
    model
      ?.toLowerCase()
      .split(/[^a-z0-9]+/)
      .findLast((part) => /[a-z]/.test(part) && !FAMILY_WORDS.has(part)) ?? undefined;
  return (word === undefined ? runtime : `${runtime}-${word}`).slice(0, NAME_LENGTH).replace(/-+$/, "");
}

/** The list a change leads to: ids kept for advisors the channel has, new ones for the rest, every name unique. */
export function advisorsAfter(before: readonly ChannelAdvisorDto[], asked: readonly ChannelAdvisorInput[]): ChannelAdvisorDto[] {
  const known = new Set(before.map((each) => each.id));
  const taken = new Set<string>();
  for (const each of asked) {
    if (each.name === undefined) continue;
    if (taken.has(each.name)) throw new InvalidRequestError(`Two advisors are named ${each.name}: give each its own name.`);
    taken.add(each.name);
  }
  const ids = new Set<string>();
  return asked.map((each) => {
    const id = each.id !== undefined && known.has(each.id) && !ids.has(each.id) ? each.id : randomUUID();
    ids.add(id);
    const model = each.model ?? null;
    let name = each.name;
    if (name === undefined) {
      const base = advisorBaseName(each.runtime, model);
      name = base;
      for (let n = 2; taken.has(name); n += 1) name = `${base.slice(0, NAME_LENGTH - String(n).length - 1)}-${n}`;
      taken.add(name);
    }
    return { id, name, runtime: each.runtime as IsolatedPanelRuntime, model, effort: each.effort ?? null };
  });
}

/** `codex-astra (codex · gpt-6.3-astra · high)`. */
export function describeAdvisor(advisor: ChannelAdvisorDto): string {
  return `${advisor.name} (${[advisor.runtime, advisor.model ?? "default model", ...(advisor.effort === null ? [] : [advisor.effort])].join(" · ")})`;
}

/** Field by field: a list read back from jsonb has its keys in another order. */
const same = (a: readonly ChannelAdvisorDto[], b: readonly ChannelAdvisorDto[]): boolean =>
  a.length === b.length &&
  a.every((x, i) => {
    const y = b[i]!;
    return x.id === y.id && x.name === y.name && x.runtime === y.runtime && x.model === y.model && x.effort === y.effort;
  });

/** What the channel is told of a change, or undefined when nothing changed. */
export function describeAdvisorsChange(before: readonly ChannelAdvisorDto[], after: readonly ChannelAdvisorDto[]): string | undefined {
  if (same(before, after)) return undefined;
  if (after.length === 0) return "removed this channel's advisors: `pier consult` no longer works here.";
  return `set this channel's advisors: ${after.map(describeAdvisor).join(", ")}. Agents here ask them with \`pier consult\`; ${after[0]!.name} is asked by default.`;
}

export async function setChannelAdvisors(
  tx: DbTx,
  caller: Pick<Actor, "id" | "kind" | "role" | "run">,
  options: { readonly channel: string; readonly advisors: readonly ChannelAdvisorInput[] },
): Promise<{ readonly response: ChannelAdvisorsResponse; readonly event?: MessageDto | undefined }> {
  requireOwner(caller, "Only the owner sets a channel's advisors: they decide which models answer and whose account they spend.");
  const wakeDepth = await holdCaller(tx, caller);
  const asked = options.channel.trim().replace(/^#/, "");
  const [channel] = await tx
    .select({ id: conversations.id })
    .from(conversations)
    .innerJoin(root, isRootOfConversation)
    .where(and(channelNamed(asked), visibleTo(caller.id)));
  if (channel === undefined) throw new InvalidRequestError(`No channel named #${asked}.`);

  // The conversation's lock before its row, as every message written there takes them; re-read under it.
  await lockConversationsInOrder(tx, [channel.id]);
  const [locked] = await tx
    .select({ name: conversations.name, archivedAt: conversations.archivedAt, advisors: conversations.advisors })
    .from(conversations)
    .where(eq(conversations.id, channel.id))
    .for("no key update");
  if (locked === undefined || locked.name === null || locked.archivedAt !== null) throw new InvalidRequestError(`No channel named #${asked}.`);

  const after = advisorsAfter(locked.advisors, options.advisors);
  const change = describeAdvisorsChange(locked.advisors, after);
  const response = { channel: `#${locked.name}`, advisors: after };
  if (change === undefined) return { response };
  const event = await recordChannelChange(tx, caller, channel.id, change, wakeDepth);
  await tx.update(conversations).set({ advisors: after }).where(eq(conversations.id, channel.id));
  return { response, event };
}
