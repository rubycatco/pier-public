import { HANDLE_PATTERN } from "@pier/shared/protocol";

import { generateToken, hashToken, issueActorToken } from "./auth/tokens.ts";
import type { DbTx } from "./db/client.ts";
import { actors, conversationMembers, conversations, runners } from "./db/schema.ts";
import { InvalidRequestError } from "./errors.ts";

export interface BootstrapOptions {
  readonly ownerHandle: string;
  readonly agentHandle: string;
  /** The runtime the first agent uses, such as `claude` or `codex`. */
  readonly agentRuntime: string;
}

/** What a fresh installation consists of. The tokens exist nowhere else: only their hashes are stored. */
export interface BootstrapResult {
  readonly owner: { readonly handle: string; readonly token: string };
  readonly agent: { readonly handle: string; readonly runtime: string };
  readonly runner: { readonly name: string; readonly token: string };
  readonly channel: { readonly name: string };
}

export class AlreadyBootstrappedError extends Error {
  override readonly name = "AlreadyBootstrappedError";

  constructor() {
    super("This database already has actors. Bootstrap runs once, on an empty database.");
  }
}

/**
 * Sets up an empty database for one person: the owner, the runner on their
 * machine, a first agent on that runner, and `#general` with both in it.
 */
export async function bootstrapWorkspace(tx: DbTx, options: BootstrapOptions): Promise<BootstrapResult> {
  for (const handle of [options.ownerHandle, options.agentHandle]) {
    if (!HANDLE_PATTERN.test(handle)) {
      throw new InvalidRequestError(
        `"${handle}" is not a valid handle. Use 1 to 32 lower-case letters, digits, "-" or "_", starting with a letter or digit.`,
      );
    }
  }
  if (options.ownerHandle === options.agentHandle) {
    throw new InvalidRequestError("The owner and the agent need different handles.");
  }
  const [existing] = await tx.select({ id: actors.id }).from(actors).limit(1);
  if (existing !== undefined) throw new AlreadyBootstrappedError();

  const [owner] = await tx
    .insert(actors)
    .values({ kind: "human", handle: options.ownerHandle, displayName: options.ownerHandle, role: "owner" })
    .returning({ id: actors.id });
  if (owner === undefined) throw new Error("Creating the owner returned no row");

  const runnerName = "local";
  const runnerToken = generateToken("pier_rnr");
  const [runner] = await tx
    .insert(runners)
    .values({ name: runnerName, kind: "local_daemon", tokenHash: hashToken(runnerToken), ownerActorId: owner.id })
    .returning({ id: runners.id });
  if (runner === undefined) throw new Error("Creating the runner returned no row");

  const [agent] = await tx
    .insert(actors)
    .values({
      kind: "agent",
      handle: options.agentHandle,
      displayName: options.agentHandle,
      defaultRunnerId: runner.id,
      runtime: options.agentRuntime,
    })
    .returning({ id: actors.id });
  if (agent === undefined) throw new Error("Creating the agent returned no row");

  const channelName = "general";
  const [channel] = await tx
    .insert(conversations)
    .values({ kind: "channel", name: channelName })
    .returning({ id: conversations.id });
  if (channel === undefined) throw new Error("Creating the channel returned no row");
  await tx.insert(conversationMembers).values([
    { conversationId: channel.id, actorId: owner.id, role: "admin" },
    { conversationId: channel.id, actorId: agent.id },
  ]);

  return {
    owner: { handle: options.ownerHandle, token: await issueActorToken(tx, owner.id) },
    agent: { handle: options.agentHandle, runtime: options.agentRuntime },
    runner: { name: runnerName, token: runnerToken },
    channel: { name: channelName },
  };
}
