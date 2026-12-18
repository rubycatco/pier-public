/**
 * The top of a Task's Map (T-679): where the Task is now in one sentence, whom it waits for and since when, what it
 * came from and needs first, and one bar of whose hands it was in over its life.
 */

import { parseRef } from "@pier/shared/protocol";

import { hashForRef } from "../routeHash.ts";
import { flowDuration, heldUpNow } from "../tasks/flow.ts";
import { handsOf, type Hands } from "../tasks/flowHands.ts";
import { CHIP, Icon, LINK, TONE } from "./bits.tsx";
import { HandleAvatar, TONE_FILL, TONE_SURFACE, ToneDot, useIsAgent, type MapTone } from "./mapBits.tsx";
import { FlowError, useFlowModel, type FlowModel } from "./TaskFlow.tsx";
import { TaskLink } from "./TaskLink.tsx";

const MUTED = "text-ink-500 dark:text-ink-400";

function toneOf(model: FlowModel): MapTone {
  switch (model.data.status) {
    case "done":
      return "done";
    case "waiting":
      return "person";
    case "in_progress":
      return "agent";
    default:
      return "idle";
  }
}

function HandsBar({ hands, at, closed }: { readonly hands: Hands; readonly at: FlowModel["at"]; readonly closed: boolean }) {
  const total = Math.max(1, hands.end - hands.start);
  const percent = (ms: number) => `${(ms / total) * 100}%`;
  return (
    <div>
      <div aria-hidden="true" className="relative h-2.5 overflow-hidden rounded-[3px] bg-ink-100 dark:bg-ink-800">
        {hands.parts.map((part) => (
          <span
            key={part.start}
            title={`${part.who === undefined ? "Nobody" : `@${part.who}`} · ${flowDuration(part.end - part.start)}`}
            className={`absolute inset-y-0 min-w-0.5 rounded-[2px] ${TONE_FILL[part.tone]}`}
            style={{ left: `min(${percent(part.start - hands.start)}, 100% - 2px)`, width: percent(part.end - part.start) }}
          />
        ))}
      </div>
      <div aria-hidden="true" className={`mt-0.5 flex justify-between text-[11px] ${MUTED}`}>
        <span>{at(hands.start)}</span>
        <span>{closed ? at(hands.end, hands.start) : "Now"}</span>
      </div>
      {hands.totals.length > 0 && (
        <ul aria-label="Time each had it" className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-ink-700 dark:text-ink-200">
          {hands.totals.slice(0, 5).map((each) => (
            <li key={each.who} className="flex items-center gap-1">
              <HandleAvatar handle={each.who} />
              <span>{each.who}</span>
              <span className="font-semibold">{flowDuration(each.ms)}</span>
              <ToneDot tone={each.tone} />
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function TaskNow({ taskRef, inSidebar = false }: { readonly taskRef: string; readonly inSidebar?: boolean }) {
  const model = useFlowModel(taskRef, inSidebar);
  const isAgent = useIsAgent();
  if (model.data === undefined) return <FlowError taskRef={taskRef} error={model.error} />;
  const { data, summary, caption, note, request, running, at, now, me } = model;
  const tone = toneOf(model);
  const holder = data.current.holder.kind === "actor" ? data.current.holder.handle : undefined;
  const closed = data.status === "done" || data.status === "canceled";
  const hands = handsOf(data, now, isAgent);
  const origin = data.origin === null ? undefined : parseRef(data.origin);
  const originHash = origin === undefined ? undefined : hashForRef(origin, me.handle);
  const heldUp = heldUpNow(data);
  return (
    <div className="@container">
      <section
        aria-label={`Where ${data.ref} is now`}
        data-task-now={data.ref}
        className={`flex flex-col gap-3 rounded-xl px-3.5 py-3 ring-1 @2xl:flex-row @2xl:items-start @2xl:gap-6 @2xl:px-4 ${TONE_SURFACE[tone]}`}
      >
        <div className="min-w-0 flex-1">
          <h2 className={`flex flex-wrap items-center gap-x-2 gap-y-1 text-lg leading-tight font-bold tracking-tight @2xl:text-xl ${request ? "text-signal-700 dark:text-signal-300" : ""}`}>
            {holder !== undefined && !closed ? <HandleAvatar handle={holder} size="tiny" /> : data.status === "done" ? (
              <Icon name="check" className="size-4 rounded-full border-[1.5px] border-current text-emerald-700 dark:text-emerald-400" />
            ) : (
              <ToneDot tone={tone} className="size-3" />
            )}
            <span className="sr-only">Now: </span>
            <span className="min-w-0">{summary.headline}</span>
            {summary.detail && <span className={`text-base font-medium ${MUTED}`}>{summary.detail}</span>}
            {running && (
              <span className={`${CHIP} ${TONE.sea} gap-1 text-xs font-medium`}>
                <span aria-hidden="true" className="size-1.5 animate-pulse rounded-full bg-sky-600 dark:bg-sky-400" />
                running now
              </span>
            )}
          </h2>
          {note && <p className={`mt-1 line-clamp-2 text-[13px] ${MUTED}`}>{note}</p>}
          <p className={`mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-xs @2xl:text-[13px] ${MUTED}`}>
            {caption !== null && !running && <span>{caption} ·</span>}
            {data.origin !== null && (
              <span>
                From {originHash === undefined ? data.origin : <a href={originHash} className={`font-mono ${LINK}`}>{data.origin}</a>} ·
              </span>
            )}
            <span>made {at(hands.start)}</span>
            {heldUp.length > 0 && (
              <span>
                · needs first{" "}
                {heldUp.map((needed, index) => (
                  <span key={needed.ref}>
                    {index > 0 && ", "}
                    <TaskLink taskRef={needed.ref} className={LINK}>{needed.ref}</TaskLink>
                    {needed.title === null ? "" : ` ${needed.title}`}
                  </span>
                ))}
              </span>
            )}
          </p>
        </div>
        <div className="w-full shrink-0 @2xl:w-72">
          <div className="mb-1 flex items-baseline justify-between gap-2">
            <span className="text-[11px] font-semibold tracking-wide text-ink-600 uppercase dark:text-ink-300">Who had it</span>
            <span className="text-base font-bold tabular-nums">{model.timeline.total === null ? "—" : flowDuration(model.timeline.total)}</span>
          </div>
          <HandsBar hands={hands} at={at} closed={closed} />
        </div>
      </section>
    </div>
  );
}
