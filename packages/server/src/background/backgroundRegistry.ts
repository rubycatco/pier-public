/**
 * The background processes (`pier bg`) on each connected machine, as its daemon
 * last reported them. Kept in memory only: the processes are the daemon's, and
 * it sends the whole list again whenever it connects. A machine whose daemon is
 * not connected shows none, since nothing could stop them from here.
 */

import { eq } from "drizzle-orm";

import type { BackgroundProcessDto, BackgroundProcessesResponse, ServerFrame } from "@pier/shared/protocol";

import { manageableRunners } from "../auth/permissions.ts";
import type { Actor } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { runners } from "../db/schema.ts";
import { BackgroundNotFoundError, ForbiddenError } from "../errors.ts";

export interface BackgroundRegistry {
  /** The daemon's whole list, from `runner:ready` or `bg:snapshot`. */
  reported(runnerId: string, processes: readonly BackgroundProcessDto[]): void;
  disconnected(runnerId: string): void;
  /** The processes on the machines the actor may manage: those it owns, or all of them for an owner or admin. */
  list(actor: Actor): Promise<BackgroundProcessesResponse>;
  /** Asks the machine's daemon to kill the process. */
  stop(actor: Actor, id: string): Promise<BackgroundProcessDto>;
}

export function createBackgroundRegistry({
  db,
  send,
  onChange,
}: {
  readonly db: DbPool;
  readonly send: (runnerId: string, frame: ServerFrame) => boolean;
  readonly onChange?: () => void;
}): BackgroundRegistry {
  const byRunner = new Map<string, readonly BackgroundProcessDto[]>();

  const manageable = async (actor: Actor): Promise<Map<string, string>> => {
    const scope = manageableRunners(actor);
    if (scope === "none") throw new ForbiddenError("Agents manage their own background processes with pier bg.");
    const rows = await db
      .select({ id: runners.id, name: runners.name })
      .from(runners)
      .where(scope === "all" ? undefined : eq(runners.ownerActorId, scope.ownerId));
    return new Map(rows.map((row) => [row.id, row.name]));
  };

  return {
    reported(runnerId, processes) {
      byRunner.set(runnerId, processes);
      onChange?.();
    },
    disconnected(runnerId) {
      if (byRunner.delete(runnerId)) onChange?.();
    },
    async list(actor) {
      const names = await manageable(actor);
      return {
        processes: [...byRunner].flatMap(([runnerId, processes]) => {
          const runnerName = names.get(runnerId);
          return runnerName === undefined ? [] : processes.map((entry) => ({ ...entry, runner_id: runnerId, runner_name: runnerName }));
        }),
      };
    },
    async stop(actor, id) {
      const names = await manageable(actor);
      for (const [runnerId, processes] of byRunner) {
        const found = processes.find((entry) => entry.id === id);
        if (found !== undefined && names.has(runnerId) && send(runnerId, { type: "bg:stop", id })) return found;
      }
      throw new BackgroundNotFoundError(id);
    },
  };
}
