import { useQueries, useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";

import { parseRef, type WakeDto } from "@pier/shared/protocol";
import { Icon, INLINE_QUIET_BUTTON } from "@pier/design/bits";

import { previewedMessage, previewLine } from "../messages/refPreview.ts";
import { hashForConversation, hashForTarget } from "../routes.ts";
import { LONG_REASON, placeLabel, ruleWords, untilDue, wakePlace, type WakePlace } from "../runs/repeatingWakes.ts";
import { queryPrefix } from "../sync/queryRefresh.ts";
import { calendarDayKey, formatDateKeyDay, formatFullDateTime, formatHourMinute } from "../time.ts";
import { useSession } from "./session.ts";
import { RefStub } from "./RefStub.tsx";
import { StopButton } from "./StopButton.tsx";
import { Who } from "./Who.tsx";

/** Titles change seldom, and a wrong one for a few minutes misleads no one: read them at most this often. */
const TITLE_STALE_MS = 5 * 60_000;

/**
 * The titles of the Tasks, Docs and threads the wakes come back to, read with the owner's own requests, so it names
 * nothing the owner could not open. Under keys of their own: the Task and Doc lists refresh on every change anywhere.
 */
export function usePlaceTitles(places: readonly WakePlace[]): (place: WakePlace) => string | undefined {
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
      {parseRef(label) === undefined && <Icon name={PLACE_ICON[place.kind]} className="size-3.5 text-ink-400 dark:text-ink-500" />}
      <RefStub text={label} live cut />
      {title !== undefined && <span className="min-w-0 flex-1 truncate">{title}</span>}
    </a>
  );
}

/** What the agent comes back for, the row's main text; a long one folds to two lines, unless `whole`. */
function Reason({ text, whole }: { readonly text: string; readonly whole: boolean }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const long = !whole && [...text].length >= LONG_REASON;
  return (
    <div>
      <p id={id} data-wake-reason="" className={`text-sm leading-snug break-words whitespace-pre-line text-ink-900 dark:text-ink-50 ${long && !open ? "line-clamp-2" : ""}`}>
        {text}
      </p>
      {long && (
        <button type="button" aria-expanded={open} aria-controls={id} onClick={() => setOpen(!open)} className={`-ml-1.5 mt-0.5 ${INLINE_QUIET_BUTTON}`}>
          {open ? "Show less" : "Show all"}
        </button>
      )}
    </div>
  );
}

/**
 * One wake still to come: what for, how often, how long until then, where, and Call off. Shared by an agent's Details,
 * the Scheduled page's list and its calendar's dialog. `among` says what else stands around it: only this agent's
 * wakes (`own`), those of every agent in the order of the day (`all`), or nothing (`alone`, which folds nothing).
 */
export function WakeRow({ wake, title, nowMs, timeZone, among = "own" }: {
  readonly wake: WakeDto;
  readonly title: string | undefined;
  readonly nowMs: number;
  readonly timeZone: string;
  readonly among?: "own" | "all" | "alone";
}) {
  const { api, refreshAfterMutation } = useSession();
  const rule = wake.every == null ? { text: "Once", utc: undefined } : ruleWords(wake.every, wake.due_at, timeZone);
  const place = wakePlace(wake.conversation);
  const where = place.kind === "other" ? "its conversation" : placeLabel(place);
  const whole = `${formatFullDateTime(wake.due_at, timeZone)} · ${formatFullDateTime(wake.due_at, "UTC")}`;
  const clock = formatHourMinute(wake.due_at, timeZone);
  const Row = among === "alone" ? "div" : "li";
  return (
    <Row data-wake={wake.number} className={`flex items-start gap-x-2 ${among === "alone" ? "px-4 py-3" : "px-3 py-2.5"}`}>
      {among === "all" && (
        <time dateTime={wake.due_at} title={whole} className="w-11 shrink-0 text-sm leading-5 font-medium text-ink-900 tabular-nums dark:text-ink-50">
          {clock}
        </time>
      )}
      {/* Let the confirmation buttons wrap below the text in a narrow pane. */}
      <div className="flex min-w-0 flex-1 flex-wrap items-start gap-x-3 gap-y-2 [&>div:first-child]:basis-56 [&>div:last-child]:ml-auto">
        <StopButton
          label="Call off"
          ariaLabel={`Call off wake ${wake.number}: ${among === "all" ? `@${wake.agent_handle}, ` : ""}${rule.text.toLowerCase()} in ${where}`}
          confirm="Call it off"
          busy="Calling off…"
          confirmNote={`${wake.every == null ? "" : "This cancels all future occurrences of this wake. "}Only the agent can set this wake for ${where} again.`}
          stop={() => api.cancelWake(wake.number).then(() => refreshAfterMutation(queryPrefix("wakes")))}
        >
          {among !== "all" && <Reason text={wake.reason} whole={among === "alone"} />}
          <p className={`flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-ink-500 dark:text-ink-400 ${among === "all" ? "mb-0.5" : "mt-1"}`}>
            {among === "all" && (
              <a href={hashForTarget(`@${wake.agent_handle}`)} className="text-sm leading-5 font-medium text-ink-900 hover:underline dark:text-ink-50">
                <Who handle={wake.agent_handle} />
              </a>
            )}
            <span className={`inline-flex items-center gap-1 text-ink-700 dark:text-ink-200 ${among === "all" ? "" : "font-medium"}`} title={rule.utc}>
              {among !== "all" && <Icon name="clock" className="size-3.5 text-ink-400 dark:text-ink-500" />}
              {rule.text}
            </span>
            {among !== "all" && <span aria-hidden="true" className={among === "alone" ? "max-sm:hidden" : undefined}>·</span>}
            <span className={among === "alone" ? undefined : "whitespace-nowrap"}>
              {among !== "all" && wake.every != null && "next "}
              {among === "alone" && `${formatDateKeyDay(calendarDayKey(wake.due_at, timeZone) ?? "")}, ${clock}, `}
              <time dateTime={wake.due_at} title={whole} className="tabular-nums">
                {untilDue(wake.due_at, nowMs)}
              </time>
            </span>
          </p>
          {among === "all" && <Reason text={wake.reason} whole={false} />}
          <div className="mt-1 flex min-w-0 items-center gap-2">
            <Place wake={wake} place={place} title={title} />
            <span className="ml-auto shrink-0 font-mono text-xs text-ink-500 max-sm:hidden dark:text-ink-400" title={`pier wake cancel ${wake.number}`}>
              wake {wake.number}
            </span>
          </div>
        </StopButton>
      </div>
    </Row>
  );
}
