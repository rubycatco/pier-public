import { hashForTarget } from "../routes.ts";
import { ALERT, Avatar, BackLink, formatTime, HEADER, LINK } from "./bits.tsx";
import { LIST, NOTE } from "./ManageShared.tsx";
import { messageOf, useActors, useAgentDms, useDisplayTimeZone } from "./session.ts";

/**
 * `#/agent-dms`, for the owner (T-235): the direct conversations of two others, the latest first. Each opens
 * read-only, by its id: reading it marks nothing read, notifies nobody and wakes nobody, and it is in no inbox.
 */
export function AgentDms() {
  const dms = useAgentDms();
  const actors = useActors().data?.actors;
  const { effective: displayTimeZone } = useDisplayTimeZone();
  const seedOf = (handle: string) => actors?.find((actor) => actor.handle === handle);

  return (
    <>
      <header className={HEADER}>
        <BackLink />
        <h1 className="text-[15px] font-semibold">Agent DMs</h1>
        {dms.data !== undefined && <span className="text-sm text-ink-400 tabular-nums">{dms.data.dms.length}</span>}
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-4xl px-3 py-3.5 sm:px-5 sm:py-4">
          <p className={NOTE}>
            Direct conversations you are not part of. They are read-only: opening one marks nothing read and notifies nobody.
          </p>
          {dms.data === undefined ? (
            dms.error === null ? (
              <p className="mt-3 text-sm text-ink-500">Loading…</p>
            ) : (
              <p role="alert" className={`mt-3 ${ALERT}`}>
                {messageOf(dms.error)}
              </p>
            )
          ) : dms.data.dms.length === 0 ? (
            <p className="mt-3 text-sm text-ink-500">No direct conversations between others yet.</p>
          ) : (
            <ul className={LIST} data-agent-dms>
              {dms.data.dms.map((dm) => (
                <li key={dm.id}>
                  <a
                    href={hashForTarget(dm.id)}
                    data-agent-dm={dm.id}
                    className="flex min-w-0 items-center gap-2.5 px-3 py-2.5 hover:bg-ink-50 focus-visible:bg-ink-50 dark:hover:bg-ink-900/60 dark:focus-visible:bg-ink-900/60"
                  >
                    <span className="flex shrink-0 -space-x-1.5">
                      {dm.between.map((handle) => {
                        const actor = seedOf(handle);
                        return (
                          <Avatar key={handle} handle={handle} agent={actor?.kind !== "human"} size="icon-sm" seed={actor?.avatar_seed} />
                        );
                      })}
                    </span>
                    <span className={`min-w-0 flex-1 truncate text-sm font-medium ${LINK}`}>
                      @{dm.between[0]} ↔ @{dm.between[1]}
                    </span>
                    <span className="shrink-0 text-xs text-ink-500 tabular-nums dark:text-ink-400">
                      {formatTime(dm.last_message_at, undefined, displayTimeZone)}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </>
  );
}
