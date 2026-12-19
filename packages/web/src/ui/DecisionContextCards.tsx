/**
 * The cards of the "All context" view (T-691): each thing a request cites, opened to be read where it is cited. A
 * message shows whole (a long one folds to its TL;DR or a fade, as in a channel); a Doc section shows its text; a
 * Task its state and result; a pull request its state. Everything is read with the reader's own requests, as the
 * card over a reference tag reads it (`RefPreviewCard.tsx`), and shares that card's cache.
 */

import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { parseRef, type LinkPrDto, type MessageDto, type TaskStatus } from "@pier/shared/protocol";

import { landDocSection, sectionLandingNote } from "../docs/sectionLanding.ts";
import { extractDocOutline } from "../docs/toc.ts";
import { Markdown } from "../messages/Markdown.tsx";
import { REF_PREVIEW_UNAVAILABLE, type PreviewMessage } from "../messages/refPreview.ts";
import { hashForDoc, hashForRef, hashForTarget } from "../routeHash.ts";
import { statusLabel } from "../tasks/board.ts";
import { sectionText, type CitedItem } from "../tasks/decisionContext.ts";
import { Avatar, CHIP, Icon, LINK, TONE } from "./bits.tsx";
import { MessageTime } from "./MessageBody.tsx";
import { useActors, useDoc, useSession, useTask } from "./session.ts";
import { Who, WhoText } from "./Who.tsx";

export const MUTED = "text-ink-500 dark:text-ink-400";
export const SECTION_TITLE = "text-[11px] font-semibold tracking-wide text-ink-600 uppercase dark:text-ink-300";
const CARD = "min-w-0 rounded-xl bg-white px-3.5 py-3 ring-1 ring-ink-200 dark:bg-ink-900 dark:ring-ink-700";
const DOC_STATUS = { working: "Working", settled: "Settled", archived: "Archived" } as const;

/** The same query the card over a reference tag makes, so opening one fills the other. */
export function messageQuery(api: ReturnType<typeof useSession>["api"], message: PreviewMessage) {
  return {
    queryKey: ["refPreview", "message", message.target, message.seq] as const,
    queryFn: () => api.messages(message.target, { after: message.seq - 1, limit: 1 }),
    retry: false,
    staleTime: 60_000,
  };
}

function CardHead({ label, href, children }: { readonly label: string; readonly href: string | undefined; readonly children?: ReactNode }) {
  return (
    <p className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs">
      {href === undefined ? (
        <span className="font-mono font-medium text-ink-700 dark:text-ink-200">{label}</span>
      ) : (
        <a href={href} className={`font-mono font-medium ${LINK}`}>{label}</a>
      )}
      {children}
    </p>
  );
}

function Missing({ label }: { readonly label: string }) {
  return (
    <div className={CARD}>
      <CardHead label={label} href={undefined} />
      <p className={`mt-1 text-sm ${MUTED}`}>{REF_PREVIEW_UNAVAILABLE}</p>
    </div>
  );
}

function Loading({ label }: { readonly label: string }) {
  return (
    <div className={CARD}>
      <CardHead label={label} href={undefined} />
      <p className={`mt-1 text-sm ${MUTED}`}>Loading…</p>
    </div>
  );
}

/** Above this a cited message is cut to it behind a fade, with a button to read the rest where it is. */
const CLAMP_PX = 420;

function Clamped({ children }: { readonly children: ReactNode }) {
  const inner = useRef<HTMLDivElement>(null);
  const [tall, setTall] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const element = inner.current;
    if (element === null) return;
    const sync = (): void => setTall(element.offsetHeight > CLAMP_PX + 80);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const cut = tall && !open;
  return (
    <div className="mt-1.5">
      <div
        data-cited-fold={cut ? "folded" : "open"}
        className={cut ? "overflow-hidden mask-b-from-70%" : undefined}
        style={cut ? { maxHeight: CLAMP_PX } : undefined}
      >
        <div ref={inner}>{children}</div>
      </div>
      {tall && (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)} className={`mt-1 text-xs font-medium ${LINK}`}>
          {open ? "Show less" : "Show full message"}
        </button>
      )}
    </div>
  );
}

/** A Task's status as a dot: blue while an agent has it, amber while it waits for a person, green once done. */
const STATUS_DOT: Record<TaskStatus, string> = {
  in_progress: "bg-sky-600 dark:bg-sky-400",
  waiting: "bg-amber-500 dark:bg-amber-400",
  done: "bg-emerald-600 dark:bg-emerald-400",
  todo: "bg-ink-300 dark:bg-ink-600",
  backlog: "bg-ink-300 dark:bg-ink-600",
  canceled: "bg-ink-300 dark:bg-ink-600",
};

/** Someone's avatar by handle, round for people and square for agents, as everywhere else. */
function HandleAvatar({ handle }: { readonly handle: string }) {
  const actor = useActors().data?.actors.find((each) => each.handle === handle);
  return (
    <span title={`@${handle}`} className="inline-flex shrink-0">
      <Avatar handle={handle} agent={actor?.kind === "agent"} size="icon" seed={actor?.avatar_seed} />
    </span>
  );
}

/** One cited message, whole. `found` is undefined while it loads, null when it cannot be read. */
export function CitedMessageCard({ item, found, full = false }: { readonly full?: boolean; readonly item: Extract<CitedItem, { kind: "message" }>; readonly found: MessageDto | null | undefined }) {
  const { me } = useSession();
  if (found === undefined) return <Loading label={item.label} />;
  if (found === null) return <Missing label={item.label} />;
  const parsed = parseRef(item.label);
  const href = parsed === undefined ? hashForTarget(item.message.target) : hashForRef(parsed, me.handle);
  return (
    <div className={CARD} data-cited={item.label}>
      <CardHead label={item.label} href={href}>
        <span className="inline-flex items-center gap-1 font-semibold text-ink-800 dark:text-ink-100">
          <HandleAvatar handle={found.sender_handle} />
          {found.sender_handle}
        </span>
        <MessageTime at={found.created_at} />
      </CardHead>
      {full ? <div className="request-prose mt-1.5"><Markdown chat text={found.content} tldr deferMedia /></div> : <Clamped>
        <div className="message-prose">
          <Markdown chat text={found.content} tldr />
        </div>
      </Clamped>}
    </div>
  );
}

export function CitedTaskCard({ item }: { readonly item: Extract<CitedItem, { kind: "task" }> }) {
  const task = useTask(item.ref).data?.task;
  const loading = useTask(item.ref).isPending;
  if (loading) return <Loading label={item.label} />;
  if (task === undefined) return <Missing label={item.label} />;
  const result = task.result?.summary.trim();
  return (
    <div className={CARD} data-cited={item.label}>
      <CardHead label={item.label} href={hashForTarget(task.ref)}>
        <span className="inline-flex items-center gap-1 text-ink-600 dark:text-ink-300">
          <span aria-hidden="true" className={`inline-block size-2 shrink-0 rounded-full ${STATUS_DOT[task.status]}`} />
          <WhoText text={statusLabel(task)} />
        </span>
        {task.assignee !== null && <Who handle={task.assignee} className={MUTED} />}
      </CardHead>
      <p className="mt-1 text-sm font-semibold break-words">{task.title}</p>
      {result !== undefined && result !== "" && (
        <div className="request-prose mt-1.5 line-clamp-6 text-[13px]">
          <Markdown text={result} tldr />
        </div>
      )}
    </div>
  );
}

export function CitedDocCard({ item, full = false }: { readonly full?: boolean; readonly item: Extract<CitedItem, { kind: "doc" }> }) {
  const doc = useDoc(item.ref);
  const content = doc.data?.content;
  const { section, note } = useMemo(() => {
    if (content === undefined || item.section === undefined) return { section: undefined, note: undefined };
    const { headings } = extractDocOutline(content);
    const landing = landDocSection(headings, content, item.section, item.heading);
    // A section that moved or went: say so, as the card over a reference does, rather than show another as cited.
    return {
      section: landing === undefined || landing.kind === "lost" ? undefined : sectionText(content, headings, landing.heading),
      note: sectionLandingNote(landing),
    };
  }, [content, item.section, item.heading]);
  if (doc.isPending) return <Loading label={item.label} />;
  if (doc.data === undefined) return <Missing label={item.label} />;
  const info = doc.data.doc;
  const text = full && item.section === undefined ? content : section;
  return (
    <div className={CARD} data-cited={item.label}>
      <CardHead label={item.label} href={hashForDoc(info.ref, item.section, item.heading)}>
        <span className={MUTED}>{DOC_STATUS[info.status]} · v{info.version}</span>
      </CardHead>
      <p className="mt-1 text-sm font-semibold break-words">{info.title}</p>
      {note !== undefined && (
        <p data-cited-section-note="" className="mt-1.5 text-sm break-words text-amber-800 dark:text-amber-200">
          {note}
        </p>
      )}
      {text !== undefined && (
        <div className={full ? "request-prose mt-1.5" : "request-prose mt-1.5 max-h-80 overflow-y-auto rounded-lg bg-ink-50 px-3 py-2 text-[13px] dark:bg-ink-950/50"}>
          <Markdown text={text} docText deferMedia />
        </div>
      )}
    </div>
  );
}

export function CitedPrCard({ item, known }: { readonly item: Extract<CitedItem, { kind: "pr" }>; readonly known: LinkPrDto | undefined }) {
  return (
    <div className={`${CARD} flex flex-wrap items-center gap-2`} data-cited={item.label}>
      <Icon name="backlink" className={`size-4 ${MUTED}`} />
      <a href={item.url} target="_blank" rel="noreferrer" className={`font-mono text-sm font-medium ${LINK}`}>
        {item.pr}
      </a>
      {known !== undefined && (
        <span className={`${CHIP} ${known.state === "merged" ? TONE.emerald : TONE.sea}`}>
          {known.state}
          {known.deployed === undefined ? "" : known.deployed ? " · live" : " · not deployed"}
        </span>
      )}
    </div>
  );
}

/** Any cited item but a message, whose card needs its read passed in. */
export function CitedOtherCard({ item, prs }: { readonly item: Exclude<CitedItem, { kind: "message" }>; readonly prs: ReadonlyMap<string, LinkPrDto> }) {
  switch (item.kind) {
    case "task":
      return <CitedTaskCard item={item} />;
    case "doc":
      return <CitedDocCard item={item} />;
    case "pr":
      return <CitedPrCard item={item} known={prs.get(item.key)} />;
  }
}
