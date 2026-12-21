/**
 * The cards of the "All context" view (T-691): each thing a request cites, opened to be read where it is cited. A
 * message shows whole (a long one folds to its TL;DR or a fade, as in a channel); a Doc section shows its text; a
 * Task its state and result; a pull request its state. Everything is read with the reader's own requests, as the
 * card over a reference tag reads it (`RefPreviewCard.tsx`), and shares that card's cache.
 */

import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { parseRef, type LinkPrDto, type MessageDto, type TaskStatus } from "@pier/shared/protocol";

import { Markdown } from "../messages/Markdown.tsx";
import { previewedMessage, REF_PREVIEW_UNAVAILABLE, type PreviewMessage } from "../messages/refPreview.ts";
import { hashForDoc, hashForRef, hashForTarget } from "../routeHash.ts";
import { statusLabel } from "../tasks/board.ts";
import { citedDocBody, type CitedItem } from "../tasks/decisionContext.ts";
import { matchesExcerpt, type DecisionExcerpt } from "../tasks/decisionExcerpts.ts";
import { Avatar, CHIP, Icon, INLINE_QUIET_BUTTON, LINK, TONE } from "./bits.tsx";
import { MessageTime } from "./MessageBody.tsx";
import { useActors, useDoc, useSession, useTask } from "./session.ts";
import { useMediaQuery } from "./useMediaQuery.ts";
import { Who, WhoText } from "./Who.tsx";

export const MUTED = "text-ink-500 dark:text-ink-400";
export const SECTION_TITLE = "text-[11px] font-semibold tracking-wide text-ink-600 uppercase dark:text-ink-300";
const CARD_FRAME = "min-w-0 rounded-xl bg-white px-3.5 ring-1 ring-ink-200 dark:bg-ink-900 dark:ring-ink-700";
const CARD = `${CARD_FRAME} py-3`;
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
      {full ? <div className="request-prose mt-1.5"><Markdown chat text={found.content} tldr /></div> : <Clamped>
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
  const phone = useMediaQuery("(width < 40rem)");
  const [expanded, setExpanded] = useState(false);
  const body = useMemo(() => {
    if (!doc.data || (!full && !item.section)) return undefined;
    return citedDocBody(doc.data.content, doc.data.doc.title, item.section, item.heading);
  }, [doc.data, full, item.section, item.heading]);
  if (doc.isPending) return <Loading label={item.label} />;
  if (doc.data === undefined) return <Missing label={item.label} />;
  const info = doc.data.doc;
  const fold = full && phone && body?.preview !== undefined;
  const folded = fold && !expanded;
  return (
    <div className={CARD} data-cited={item.label}>
      <CardHead label={item.label} href={hashForDoc(info.ref, item.section, item.heading)}>
        <span className={MUTED}>{DOC_STATUS[info.status]} · v{info.version}</span>
        {fold && (
          <button type="button" className={`ml-auto ${INLINE_QUIET_BUTTON}`} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? "Show less" : item.section ? "Show full section" : "Show full Doc"}
          </button>
        )}
      </CardHead>
      {(folded || !body?.repeatsTitle) && <p className="mt-1 text-sm font-semibold break-words">{info.title}</p>}
      {body?.note !== undefined && (
        <p data-cited-section-note="" className="mt-1.5 text-sm break-words text-amber-800 dark:text-amber-200">
          {body.note}
        </p>
      )}
      {folded ? (
        <p className="request-prose mt-1.5 line-clamp-2">{body.preview}</p>
      ) : body?.text !== undefined && (
        <div className={full ? "request-prose mt-1.5" : "request-prose mt-1.5 max-h-80 overflow-y-auto rounded-lg bg-ink-50 px-3 py-2 text-[13px] dark:bg-ink-950/50"}>
          <Markdown text={body.text} htmlBlocks />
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
          {known.deployed === undefined ? "" : known.deployed ? " · live" : " · not live yet"}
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

/** A quote is the asker's text, not a substitute for reading its source as the current viewer. */
function ExcerptCard({ excerpt, href, markdown, pending }: {
  readonly excerpt: DecisionExcerpt;
  readonly href: string | undefined;
  readonly markdown: string | undefined;
  readonly pending: boolean;
}) {
  const { source, text } = excerpt;
  const matches = useMemo(() => markdown !== undefined && matchesExcerpt(text, markdown), [text, markdown]);
  const differs = markdown !== undefined && !matches;
  // A new revision that differs must open even if the reader collapsed an earlier one.
  const [toggle, setToggle] = useState<{ source: string; open: boolean }>();
  const expanded = markdown !== undefined && (toggle?.source === markdown ? toggle.open : differs);
  const label = pending ? "Checking…" : matches ? "Matches" : differs ? "Differs" : "Unverified";
  return (
    <article className={`${CARD_FRAME} py-2 ${expanded ? "col-span-full" : ""}`} data-excerpt={source.label}>
      <CardHead label={source.label} href={href}>
        <span className="w-18">
          <span className={`${CHIP} ${pending ? TONE.neutral : matches ? TONE.emerald : TONE.amber}`}>{label}</span>
        </span>
        <button
          type="button"
          className={`ml-auto ${INLINE_QUIET_BUTTON}`}
          disabled={markdown === undefined}
          aria-expanded={expanded}
          onClick={() => markdown !== undefined && setToggle({ source: markdown, open: !expanded })}
        >
          {expanded ? "Hide source" : "Show source"}
        </button>
      </CardHead>
      <p className="mt-1 text-sm break-words">{text}</p>
      {!pending && !matches && (
        <p className="mt-1 text-xs text-amber-800 dark:text-amber-200">
          {differs ? "The requester’s wording differs from the source." : "Could not check this passage against its source."}
        </p>
      )}
      {expanded && (
        <div className="request-prose mt-2 max-h-80 overflow-y-auto border-t border-ink-200 pt-2 dark:border-ink-700" tabIndex={0}>
          <Markdown text={markdown} chat={source.kind === "message"} htmlBlocks={source.kind === "doc"} />
        </div>
      )}
    </article>
  );
}

function MessageExcerpt({ excerpt, item }: { readonly excerpt: DecisionExcerpt; readonly item: Extract<CitedItem, { kind: "message" }> }) {
  const { api, me } = useSession();
  const read = useQuery(messageQuery(api, item.message));
  const message = read.isError ? undefined : previewedMessage(read.data?.messages, item.message.seq);
  const ref = parseRef(item.label);
  return <ExcerptCard excerpt={excerpt} href={ref && hashForRef(ref, me.handle)} markdown={message?.content} pending={read.isPending} />;
}

function DocExcerpt({ excerpt, item }: { readonly excerpt: DecisionExcerpt; readonly item: Extract<CitedItem, { kind: "doc" }> }) {
  const doc = useDoc(item.ref);
  const body = useMemo(() => doc.data && citedDocBody(doc.data.content, doc.data.doc.title, item.section, item.heading),
    [doc.data, item.section, item.heading]);
  return <ExcerptCard excerpt={excerpt} href={hashForDoc(item.ref, item.section, item.heading)}
    markdown={doc.isError || body?.note ? undefined : body?.text} pending={doc.isPending} />;
}

export function ExcerptCards({ excerpts }: { readonly excerpts: readonly DecisionExcerpt[] }) {
  if (!excerpts.length) return null;
  return (
    <section aria-label="Excerpts" className="grid min-w-0 grid-cols-[repeat(auto-fit,minmax(min(100%,18rem),1fr))] items-start gap-2">
      {excerpts.map((excerpt) => excerpt.source.kind === "message"
        ? <MessageExcerpt key={excerpt.key} excerpt={excerpt} item={excerpt.source} />
        : <DocExcerpt key={excerpt.key} excerpt={excerpt} item={excerpt.source} />)}
    </section>
  );
}
