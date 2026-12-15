/**
 * The Map (T-679) of a Task, a Doc or a thread, from `GET /api/links`: on a Task, where it is now (`TaskNow`); then
 * the story around it, what it came from, it, and what it led to (`LinkStoryMap.tsx`), what is only named apart; then,
 * folded, the Task's Flow (T-250) and every link found as an outline (T-591, `tasks/links.ts`). A solid rule in the
 * outline is a relation Pier records; a dashed one is only a name written in a brief or a result. ◎ centers a Task or
 * a Doc.
 *
 * Under the map, before the folds, "Mentioned in" (T-627): the places that refer to the center (`GET /api/refs`,
 * `References.tsx`), asked for on their own, so they can be read when the links cannot. A place Pier also links to
 * the center says how (`mentionTags`). A Task whose brief only names a Task or a Doc is listed there, not again as a chip.
 */

import { useQuery } from "@tanstack/react-query";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";

import { LINKS_MAX_DEPTH, LINKS_MAX_NODES, type LinksResponse, type RefSourceDto } from "@pier/shared/protocol";

import { ApiError } from "../api/client.ts";
import { linkStory, mentionTags, storyIsEmpty, type LinkStory } from "../tasks/linkStory.ts";
import { alsoLabel, countItems, outline, relationsLabel, type LinkItem } from "../tasks/links.ts";
import { Icon, PAGE_NOTICE } from "./bits.tsx";
import { onMentionsAsk, takeMentionsAsk } from "../tasks/mentionsFocus.ts";
import { MUTED, NodeCard, RefLink } from "./LinkNodeCard.tsx";
import { StoryMap, StoryMentions, type Produced } from "./LinkStoryMap.tsx";
import { ReferencesList, useRefsTotal } from "./References.tsx";
import { messageOf, useSession, useTask } from "./session.ts";
import { TaskFlow } from "./TaskFlow.tsx";
import { TaskNow } from "./TaskNow.tsx";

const SECTION = "text-xs font-semibold tracking-wide text-ink-600 uppercase dark:text-ink-300";

export const linksKey = (center: string) => ["links", center] as const;

function Outline({ items, side }: { readonly items: readonly LinkItem[]; readonly side: "up" | "down" }) {
  const { me } = useSession();
  return (
    <ul className="flex flex-col gap-2">
      {items.map((item) => (
        <li
          key={item.node.id}
          data-link-item={item.node.id}
          data-link-named={item.named ? "true" : undefined}
          className={`ml-1.5 border-l-2 pl-3 ${item.named ? "border-dashed border-ink-300 dark:border-ink-600" : "border-solid border-ink-300 dark:border-ink-600"}`}
        >
          <p className={`mb-1 text-xs ${MUTED}`}>
            {relationsLabel(item.relations, side)}
            {item.at !== undefined && (
              <>
                {" · "}
                <RefLink text={item.at} me={me.handle} />
              </>
            )}
          </p>
          <NodeCard node={item.node} full />
          {item.also.length > 0 && (
            <p className={`mt-1 text-xs ${MUTED}`}>
              also{" "}
              {item.also.map((each, index) => (
                <span key={each.id}>
                  {index > 0 && ", "}
                  {each.relations.map((relation) => alsoLabel(relation, each.incoming)).join(" · ")} <RefLink text={each.id} me={me.handle} />
                </span>
              ))}
            </p>
          )}
          {item.children.length > 0 && (
            <div className="mt-2">
              <Outline items={item.children} side={side} />
            </div>
          )}
        </li>
      ))}
    </ul>
  );
}

/** Every link found, nested: what the story leaves out (further hops, what is only named) is here. */
function AllLinks({ links }: { readonly links: LinksResponse }) {
  const { center, up, down } = outline(links);
  return (
    <div className="flex flex-col gap-4">
      <p className={`text-xs ${MUTED}`}>Solid: recorded by Pier. Dashed: only named in a brief or a result. ◎ centers a Task or a Doc.</p>
      {up.length > 0 && (
        <section aria-label="Came from" className="flex flex-col gap-2">
          <h3 className={SECTION}>Came from</h3>
          <Outline items={up} side="up" />
        </section>
      )}
      {center !== undefined && <NodeCard node={center} full />}
      {down.length > 0 && (
        <section aria-label="Led to" className="flex flex-col gap-2">
          <h3 className={SECTION}>Led to · {countItems(down)}</h3>
          <Outline items={down} side="down" />
        </section>
      )}
    </div>
  );
}

/** A folded part of the Map; whether it is open is remembered on the device. */
function Fold({ id, title, hint, children }: { readonly id: string; readonly title: string; readonly hint: string; readonly children: ReactNode }) {
  const key = `pier.map.${id}`;
  const [open, setOpen] = useState(() => {
    try {
      return globalThis.localStorage?.getItem(key) === "open";
    } catch {
      return false;
    }
  });
  return (
    <details
      data-map-fold={id}
      open={open}
      onToggle={(event) => {
        const next = event.currentTarget.open;
        setOpen(next);
        try {
          globalThis.localStorage?.setItem(key, next ? "open" : "closed");
        } catch {
          // Remembered for this view only.
        }
      }}
      className="group rounded-xl ring-1 ring-ink-200 dark:ring-ink-800"
    >
      <summary className="flex cursor-pointer list-none items-center gap-2 rounded-xl px-3.5 py-2.5 hover:bg-ink-50 dark:hover:bg-ink-900 [&::-webkit-details-marker]:hidden">
        <Icon name="chevronDown" className={`size-4 -rotate-90 transition-transform group-open:rotate-0 ${MUTED}`} />
        <span className="shrink-0 text-sm font-semibold whitespace-nowrap">{title}</span>
        <span className={`min-w-0 truncate text-xs ${MUTED}`}>{hint}</span>
      </summary>
      {open && <div className="border-t border-ink-200 px-3.5 pt-1 pb-4 dark:border-ink-800">{children}</div>}
    </details>
  );
}

/** The places that refer to `refText`; `tagOf` says what Pier also links between a place and the center. */
function Mentions({
  refText,
  tagOf,
  sectionRef,
  ofMessage,
}: {
  readonly refText: string;
  /** What is mentioned is the message a thread is under, not the thread: the heading names it. */
  readonly ofMessage: boolean;
  readonly tagOf?: ((source: RefSourceDto) => string | undefined) | undefined;
  readonly sectionRef: RefObject<HTMLElement | null>;
}) {
  const total = useRefsTotal(refText);
  return (
    <section ref={sectionRef} aria-label="Mentioned in" data-links-mentions={refText} className="flex scroll-mt-4 flex-col gap-2">
      <h3 className={SECTION}>
        {ofMessage ? `${refText} is mentioned in` : "Mentioned in"}
        {total === undefined || total === 0 ? "" : ` · ${total === 1 ? "1 place" : `${total} places`}`}
      </h3>
      <div className="overflow-hidden rounded-lg bg-white ring-1 ring-ink-200 dark:bg-ink-900 dark:ring-ink-700">
        <ReferencesList refText={refText} tagOf={tagOf} />
      </div>
    </section>
  );
}

/**
 * The story without what "Mentioned in" lists already: Tasks whose brief, a message, only names the center. Not for a
 * thread: its list is its root message's, while a brief naming one of its replies also names the thread.
 */
const withoutBriefNames = (story: LinkStory): LinkStory => ({
  ...story,
  namedBy: story.namedBy.filter((item) => !item.relations.every((relation) => relation === "named_in_brief")),
});

/** "Mentioned in N places" brings the list into view, and keeps it there while the map above it loads, until the reader moves. */
function useMentionsFocus(center: string) {
  const scroller = useRef<HTMLDivElement>(null);
  const mentions = useRef<HTMLElement>(null);
  const [toMentions, setToMentions] = useState(() => takeMentionsAsk(center));
  useEffect(
    () =>
      onMentionsAsk((asked) => {
        if (asked === center && takeMentionsAsk(center)) setToMentions(true);
      }),
    [center],
  );
  // After every render while asked: what loads above the list moves it.
  useLayoutEffect(() => {
    if (toMentions) mentions.current?.scrollIntoView({ block: "start" });
  });
  useEffect(() => {
    const element = scroller.current;
    if (element === null || !toMentions) return;
    const stop = (): void => setToMentions(false);
    const kinds = ["wheel", "touchstart", "keydown", "pointerdown"];
    for (const kind of kinds) element.addEventListener(kind, stop, { passive: true });
    return () => {
      for (const kind of kinds) element.removeEventListener(kind, stop);
    };
  }, [toMentions]);
  return { scroller, mentions };
}

/**
 * The Map around `center`: a Task (`T-42`), a Doc (`D-12`) or a thread (`<conversation id>:<seq>`), and what mentions
 * it. For a thread, `mentionsOf` is its message (`#general:12`): what mentions that message, not the thread, so no
 * place there is said to be linked to it.
 */
export function TaskLinks({
  center,
  name,
  inSidebar = false,
  mentionsOf,
}: {
  readonly center: string;
  readonly name?: string | undefined;
  readonly inSidebar?: boolean;
  readonly mentionsOf?: string | undefined;
}) {
  const { api } = useSession();
  const links = useQuery({ queryKey: linksKey(center), queryFn: () => api.links(center), refetchInterval: 60_000 });
  const isTask = /^T-\d+$/i.test(center);
  const task = useTask(center, isTask).data?.task;
  const shown = name ?? center;
  const refText = mentionsOf ?? center;
  const tagOf = useMemo(() => {
    if (mentionsOf !== undefined || links.data === undefined) return undefined;
    const tags = mentionTags(links.data);
    return (source: RefSourceDto) => tags.get(source.conversation_target);
  }, [links.data, mentionsOf]);
  // Heard here too (the same request as the list's), so the list is brought into view again once it has loaded.
  useRefsTotal(refText);
  const { scroller, mentions } = useMentionsFocus(center);
  const list = <Mentions refText={refText} tagOf={tagOf} sectionRef={mentions} ofMessage={mentionsOf !== undefined} />;
  const page = (children: ReactNode) => (
    <div ref={scroller} data-links={center} className="min-h-0 flex-1 overflow-y-auto">
      <div className={`mx-auto flex max-w-6xl flex-col gap-5 py-4 ${inSidebar ? "px-3" : "px-4"}`}>{children}</div>
    </div>
  );
  if (links.error !== null) {
    const missing = links.error instanceof ApiError && (links.error.code === "TASK_NOT_FOUND" || links.error.code === "DOC_NOT_FOUND" || links.error.code === "CONVERSATION_NOT_FOUND");
    if (missing) {
      return (
        <p role="alert" className={PAGE_NOTICE}>
          There is no {shown}, or you cannot see it.
        </p>
      );
    }
    // The map failed; what mentions it is asked for on its own and can still be read.
    return page(
      <>
        <p role="alert" className={`text-sm ${MUTED}`}>
          {messageOf(links.error)}
        </p>
        {list}
      </>,
    );
  }
  if (links.data === undefined) {
    return page(
      <>
        <p className={`text-sm ${MUTED}`}>Loading…</p>
        {list}
      </>,
    );
  }
  const story = linkStory(links.data);
  const middle = story.center;
  const kind = middle?.kind ?? "task";
  const produced: Produced | undefined =
    middle?.kind === "task" ? { prs: middle.prs, result: task?.result?.summary.split("\n").find((line) => line.trim() !== "") ?? null } : undefined;
  const empty = storyIsEmpty(story) && (produced === undefined || (produced.prs.length === 0 && produced.result === null));
  const total = links.data.nodes.length - 1;
  return page(
    <>
      {isTask && <TaskNow taskRef={center.toUpperCase()} inSidebar={inSidebar} />}
      <StoryMap story={story} produced={produced} centerKind={kind} />
      {empty && (
        <p className={`text-sm ${MUTED}`}>
          {kind === "doc"
            ? "Nothing links here yet: no Task is labelled outcome=" + (middle?.id ?? "") + ", made from its discussion, or names it in a brief."
            : "Nothing links here yet: no message it came from is recorded, and no Task was made from it, needs it or names it in a brief."}
        </p>
      )}
      <StoryMentions story={mentionsOf === undefined ? withoutBriefNames(story) : story} centerKind={kind} />
      {list}
      {(isTask || total > 0) && (
        <div className="flex flex-col gap-2">
          {isTask && (
            <Fold id="flow" title="Time and handoffs" hint="Waits, gaps and each change of hands">
              <TaskFlow taskRef={center.toUpperCase()} inSidebar={inSidebar} />
            </Fold>
          )}
          {total > 0 && (
            <Fold id="outline" title={`All links · ${total}`} hint={story.further > 0 ? `${story.further} further out than the map shows` : "Every link, with where it is written"}>
              <div className="pt-3">
                <AllLinks links={links.data} />
              </div>
            </Fold>
          )}
        </div>
      )}
      {links.data.truncated && (
        <p className={`text-xs ${MUTED}`}>
          Some links are left out: this view goes {LINKS_MAX_DEPTH} Tasks away and shows at most {LINKS_MAX_NODES} items. Center a Task further out to see on.
        </p>
      )}
    </>,
  );
}
