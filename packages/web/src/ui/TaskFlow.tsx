import { useEffect, useState } from "react";

import { parseRef, type TaskFlowHolder } from "@pier/shared/protocol";

import { ApiError } from "../api/client.ts";
import { hashForRef, hashForTarget, withMessage } from "../routeHash.ts";
import { describeNode, describeNow, formatSpan, groupFlow, spanOf, stretchLabel, timeByHolder, type NowTone } from "../tasks/flow.ts";
import { CHIP, formatTime, LINK, TONE } from "./bits.tsx";
import { messageOf, useDisplayTimeZone, useSession, useTaskFlow } from "./session.ts";
import { TaskLink } from "./TaskLink.tsx";

/** The clock the Flow's open stretch runs up to, a tick a minute. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

const NOW_TONE: Record<NowTone, string> = {
  waiting: "bg-amber-50 ring-amber-600/25 dark:bg-amber-950/40 dark:ring-amber-400/30",
  working: "bg-sky-50 ring-sky-700/20 dark:bg-sky-950/40 dark:ring-sky-400/30",
  idle: "bg-ink-50 ring-ink-300/60 dark:bg-ink-800/40 dark:ring-ink-700/60",
  closed: "bg-ink-50 ring-ink-300/60 dark:bg-ink-800/40 dark:ring-ink-700/60",
  unclear: "bg-ink-50 ring-ink-300/60 dark:bg-ink-800/40 dark:ring-ink-700/60",
};

const DOT: Record<TaskFlowHolder["kind"], string> = {
  actor: "bg-sky-500",
  person: "bg-sky-500",
  nobody: "bg-ink-300 dark:bg-ink-600",
  backlog: "bg-ink-300 dark:bg-ink-600",
  outside: "bg-amber-500",
  done: "bg-emerald-500",
  canceled: "bg-ink-400",
  unclear: "bg-ink-200 ring-1 ring-ink-400 dark:bg-ink-800",
};

/**
 * How a Task went (T-250): where it is now, then each stretch during which the same one had its next move, how
 * long it lasted, and the events in it. Read from the workroom's events by the server, whole, however many
 * messages the Conversation has loaded.
 */
export function TaskFlow({ taskRef }: { readonly taskRef: string }) {
  const { me } = useSession();
  const flow = useTaskFlow(taskRef);
  const now = useNow();
  const { effective: timeZone } = useDisplayTimeZone();
  const at = (iso: string): string => formatTime(iso, new Date(now), timeZone);

  if (flow.data === undefined) {
    return flow.error === null ? (
      <p className="m-auto p-4 text-sm text-ink-500">Loading…</p>
    ) : (
      <p role="alert" className="m-auto p-4 text-center text-sm text-red-700 dark:text-red-400">
        {flow.error instanceof ApiError && flow.error.code === "TASK_NOT_FOUND"
          ? `There is no Task ${taskRef}, or you cannot see it.`
          : messageOf(flow.error)}
      </p>
    );
  }

  const data = flow.data;
  const summary = describeNow(data, now);
  const totals = timeByHolder(data, now);
  const groups = groupFlow(data);
  const origin = data.origin === null ? undefined : parseRef(data.origin);
  const originHash = origin === undefined ? undefined : hashForRef(origin, me.handle);
  const eventHash = (seq: number): string => withMessage(hashForTarget(data.ref), seq);

  return (
    <section aria-label={`Flow of ${data.ref}`} className="min-h-0 flex-1 overflow-y-auto px-4 py-3 text-sm">
      <div className={`rounded-lg px-3 py-2.5 ring-1 ring-inset ${NOW_TONE[summary.tone]}`}>
        <p className="font-semibold text-ink-900 dark:text-ink-50">
          <span className="sr-only">Now: </span>
          {summary.headline}
          {summary.detail !== null && <span className="font-normal text-ink-600 dark:text-ink-300"> · {summary.detail}</span>}
        </p>
        {data.current.waiting_note !== null && (
          <p className="mt-1 line-clamp-3 text-xs break-words whitespace-pre-line text-ink-700 dark:text-ink-300">{data.current.waiting_note}</p>
        )}
        {data.current.needs.length > 0 && (
          <p className="mt-1 text-xs text-ink-600 dark:text-ink-300">
            Needs first:{" "}
            {data.current.needs.map((needed, index) => (
              <span key={needed.ref}>
                {index > 0 && ", "}
                <TaskLink taskRef={needed.ref} className={LINK}>
                  {needed.ref}
                </TaskLink>
                {needed.title === null ? "" : ` ${needed.title}`}
              </span>
            ))}
          </p>
        )}
      </div>

      <p className="mt-2 text-xs text-ink-500 dark:text-ink-400">
        Made {at(data.created_at)}
        {data.origin !== null && (
          <>
            {" from "}
            {originHash === undefined ? (
              <span className="font-mono">{data.origin}</span>
            ) : (
              <a href={originHash} className={`font-mono ${LINK}`}>
                {data.origin}
              </a>
            )}
          </>
        )}
        {totals.length > 0 && (
          <>
            {" · "}
            <span aria-label="Time each had it">{totals.map((total) => `${total.who} ${formatSpan(total.ms)}`).join(" · ")}</span>
          </>
        )}
      </p>

      <ol aria-label="Stretches" className="mt-3 space-y-3">
        {groups.map(({ stretch, nodes }) => {
          const open = stretch.to === null;
          const current = open && stretch.holder.kind !== "done" && stretch.holder.kind !== "canceled";
          return (
            <li key={stretch.from_seq} aria-current={current ? "step" : undefined} className="relative pl-5">
              <span aria-hidden="true" className={`absolute top-1.5 left-0.5 size-2.5 rounded-full ${DOT[stretch.holder.kind]}`} />
              <p className="flex flex-wrap items-baseline gap-x-2">
                <span className={`font-medium ${stretch.holder.kind === "unclear" ? "text-ink-500 italic" : "text-ink-900 dark:text-ink-50"}`}>
                  {stretchLabel(stretch.holder)}
                </span>
                {stretch.holder.kind !== "done" && stretch.holder.kind !== "canceled" && (
                  <span className={current ? `${CHIP} ${TONE.amber}` : "text-xs text-ink-500 tabular-nums dark:text-ink-400"}>
                    {formatSpan(spanOf(stretch, now))}
                    {current ? " so far" : ""}
                  </span>
                )}
                <span className="text-xs text-ink-400 dark:text-ink-500">{at(stretch.from)}</span>
              </p>
              {nodes.length > 0 && (
                <ul className="mt-1 space-y-1 border-l border-ink-200 pl-3 dark:border-ink-800">
                  {nodes.map((node) => (
                    <li key={node.seq} className="text-xs text-ink-600 dark:text-ink-300">
                      {describeNode(node).map((line, index) => (
                        <div key={index} className="break-words">
                          {index === 0 && (
                            <a
                              href={eventHash(node.seq)}
                              className="mr-1.5 text-ink-400 tabular-nums hover:underline dark:text-ink-500"
                              title={`${data.ref}:${node.seq}`}
                            >
                              {at(node.at)}
                            </a>
                          )}
                          {index === 0 && (
                            <span className="font-medium text-ink-800 dark:text-ink-100">{node.by === null ? "Pier" : `@${node.by}`} </span>
                          )}
                          {line.text}
                          {line.quote !== null && line.quote !== "" && (
                            <span className="mt-0.5 line-clamp-2 block border-l-2 border-ink-200 pl-2 whitespace-pre-line text-ink-500 dark:border-ink-700 dark:text-ink-400">
                              {line.quote}
                            </span>
                          )}
                        </div>
                      ))}
                    </li>
                  ))}
                </ul>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
