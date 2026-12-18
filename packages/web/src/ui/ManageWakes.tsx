import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useMemo, useState } from "react";

import type { WakeDto } from "@pier/shared/protocol";

import { previewedMessage, previewLine } from "../messages/refPreview.ts";
import { hashForAgentDetails, hashForConversation } from "../routes.ts";
import { LONG_REASON, placeLabel, repeatingWakesByAgent, ruleWords, untilDue, wakePlace, type WakePlace } from "../runs/repeatingWakes.ts";
import { formatFullDateTime } from "../time.ts";
import { Icon, LIST_PANEL } from "./bits.tsx";
import { NOTE, SectionHead } from "./ManageShared.tsx";
import { useDisplayTimeZone, useSession, useWakes } from "./session.ts";
import { StopButton } from "./StopButton.tsx";

/** Titles change seldom, and a wrong one for a few minutes misleads no one: read them at most this often. */
const TITLE_STALE_MS = 5 * 60_000;

/**
 * The titles of the Tasks, Docs and threads the wakes come back to, read with the owner's own requests, so it names
 * nothing the owner could not open. Under keys of their own: the Task and Doc lists refresh on every change anywhere.
 */
function usePlaceTitles(places: readonly WakePlace[]): (place: WakePlace) => string | undefined {
  const { api } = useSession();
  const taskRefs = [...new Set(places.flatMap((place) => (place.kind === "task" ? [place.ref] : [])))].toSorted();
  const docRefs = [...new Set(places.flatMap((place) => (place.kind === "doc" ? [place.ref] : [])))].toSorted();
  const threads = [...new Map(places.flatMap((place) => (place.kind === "thread" ? [[`${place.parent}:${place.seq}`, place] as const] : []))).values()];
  const tasks = useQuery({
    queryKey: ["wakeTitles", "tasks", taskRefs.join(",")],
    queryFn: () => api.tasksByRefs(taskRefs),
    enabled: taskRefs.length > 0,
    staleTime: TITLE_STALE_MS,
  });
  const docs = useQueries({
    queries: docRefs.map((ref) => ({ queryKey: ["wakeTitles", "doc", ref], queryFn: () => api.doc(ref), retry: false, staleTime: TITLE_STALE_MS })),
  });
  const roots = useQueries({
    queries: threads.map(({ parent, seq }) => ({
      // The same read as the card over `#dev:12`, so either fills the other's cache. `peek`: it marks nothing read.
      queryKey: ["refPreview", "message", parent, seq],
      queryFn: () => api.messages(parent, { after: seq - 1, limit: 1 }),
      retry: false,
      staleTime: TITLE_STALE_MS,
    })),
  });
  return (place) => {
    if (place.kind === "task") return tasks.data?.tasks.find((task) => task.ref === place.ref)?.title;
    if (place.kind === "doc") return docs[docRefs.indexOf(place.ref)]?.data?.doc.title;
    if (place.kind === "thread") {
      const index = threads.findIndex(({ parent, seq }) => parent === place.parent && seq === place.seq);
      const root = previewedMessage(roots[index]?.data?.messages, place.seq);
      return root === undefined ? undefined : previewLine(root.content);
    }
    return undefined;
  };
}

const PLACE_ICON = { task: "task", doc: "docs", thread: "thread", channel: "hash", dm: "at", other: "hash" } as const;

/** Where the wake comes back to: the Task's, Doc's or thread's title after its reference, one line, a link there. */
function Place({ wake, place, title }: { readonly wake: WakeDto; readonly place: WakePlace; readonly title: string | undefined }) {
  const label = placeLabel(place);
  return (
    <a
      href={hashForConversation(wake.conversation)}
      data-wake-place={place.kind}
      title={title === undefined ? label : `${label} · ${title}`}
      className="group/place flex min-w-0 items-center gap-1.5 text-xs text-ink-600 hover:text-ink-900 dark:text-ink-300 dark:hover:text-ink-50"
    >
      <Icon name={PLACE_ICON[place.kind]} className="size-3.5 text-ink-400 dark:text-ink-500" />
      <span className="shrink-0 font-mono font-medium text-ink-700 group-hover/place:underline dark:text-ink-200">{label}</span>
      {title !== undefined && <span className="min-w-0 truncate">{title}</span>}
    </a>
  );
}

/** What the agent comes back for, the row's main text; a long one folds to two lines. */
function Reason({ text }: { readonly text: string }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const long = [...text].length >= LONG_REASON;
  return (
    <div>
      <p id={id} data-wake-reason="" className={`text-sm leading-snug break-words whitespace-pre-line text-ink-900 dark:text-ink-50 ${long && !open ? "line-clamp-2" : ""}`}>
        {text}
      </p>
      {long && (
        <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)} className="mt-0.5 text-xs font-medium text-ink-500 hover:text-ink-900 hover:underline dark:text-ink-400 dark:hover:text-ink-50">
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

function WakeRow({ wake, title, nowMs, timeZone }: { readonly wake: WakeDto; readonly title: string | undefined; readonly nowMs: number; readonly timeZone: string }) {
  const { api } = useSession();
  const queries = useQueryClient();
  const rule = ruleWords(wake.every ?? "", wake.due_at, timeZone);
  const place = wakePlace(wake.conversation);
  const where = place.kind === "other" ? "its conversation" : placeLabel(place);
  return (
    // On a phone the two buttons that confirm go under the text rather than squeeze it.
    <li data-wake={wake.number} className="flex flex-wrap items-start gap-x-3 gap-y-2 px-3 py-2.5 sm:px-4 [&>div:first-child]:basis-56 [&>div:last-child]:ml-auto">
      <StopButton
        label="Call off"
        ariaLabel={`Call off wake ${wake.number} of @${wake.agent_handle}: ${rule.text.toLowerCase()} in ${where}`}
        confirm="Call it off"
        busy="Calling off…"
        confirmNote={`@${wake.agent_handle} stops coming back to ${where}. Only the agent can set it again.`}
        stop={() => api.cancelWake(wake.number).then(() => queries.invalidateQueries({ queryKey: ["wakes"] }))}
      >
        <Reason text={wake.reason} />
        <p className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-ink-500 dark:text-ink-400">
          <span className="inline-flex items-center gap-1 font-medium text-ink-700 dark:text-ink-200" title={rule.utc}>
            <Icon name="clock" className="size-3.5 text-ink-400 dark:text-ink-500" />
            {rule.text}
          </span>
          <span aria-hidden="true">·</span>
          <span className="whitespace-nowrap">
            next{" "}
            <time dateTime={wake.due_at} title={`${formatFullDateTime(wake.due_at, timeZone)} · ${formatFullDateTime(wake.due_at, "UTC")}`} className="tabular-nums">
              {untilDue(wake.due_at, nowMs)}
            </time>
          </span>
          {/* The number is for `pier wake cancel`, which a phone does not run. */}
          <span aria-hidden="true" className="max-sm:hidden">·</span>
          <span className="whitespace-nowrap font-mono max-sm:hidden text-ink-400 dark:text-ink-500" title={`pier wake cancel ${wake.number}`}>
            wake {wake.number}
          </span>
        </p>
        <div className="mt-1 flex min-w-0">
          <Place wake={wake} place={place} title={title} />
        </div>
      </StopButton>
    </li>
  );
}

/**
 * The wakes agents set to come back again and again (`pier wake --every`), wherever the owner can see: by agent,
 * each with what it is for, how often in the reader's time zone, when next, and where; any can be called off.
 */
export function RepeatingWakes({ query, nowMs }: { readonly query: ReturnType<typeof useWakes>; readonly nowMs: number }) {
  const { effective: timeZone } = useDisplayTimeZone();
  const all = query.data?.wakes;
  const groups = useMemo(() => repeatingWakesByAgent(all ?? []), [all]);
  const places = useMemo(() => groups.flatMap(({ wakes }) => wakes.map((wake) => wakePlace(wake.conversation))), [groups]);
  const titleOf = usePlaceTitles(places);
  const count = groups.reduce((total, { wakes }) => total + wakes.length, 0);
  return (
    <section id="manage-repeating-wakes" aria-labelledby="manage-repeating-wakes-heading" className="border-t border-ink-200 pt-4 dark:border-ink-800">
      <SectionHead id="manage-repeating-wakes-heading" title="Repeating wakes" count={all === undefined ? undefined : count} />
      {count > 0 ? (
        <p className={`mt-1 ${NOTE}`}>
          Agents set these with <code className="font-mono">pier wake --every</code>. They repeat until called off. Times are in {timeZone}.
        </p>
      ) : (
        <p className={`mt-1 ${NOTE}`}>{query.isPending ? "Loading wakes…" : query.isError ? "Could not load wakes." : "No repeating wakes are scheduled."}</p>
      )}
      <div className="mt-3 space-y-4">
        {groups.map(({ agent, wakes }) => (
          <div key={agent} data-wake-agent={agent}>
            <h3 className="flex items-baseline gap-2 text-sm">
              <a className="font-semibold text-ink-900 hover:underline dark:text-ink-50" href={hashForAgentDetails(agent)}>
                @{agent}
              </a>
              <span className={NOTE}>
                {wakes.length === 1 ? "1 wake" : `${wakes.length} wakes`}
              </span>
            </h3>
            <ul className={`mt-1.5 ${LIST_PANEL}`}>
              {wakes.map((wake) => (
                <WakeRow key={wake.number} wake={wake} title={titleOf(wakePlace(wake.conversation))} nowMs={nowMs} timeZone={timeZone} />
              ))}
            </ul>
          </div>
        ))}
      </div>
    </section>
  );
}
