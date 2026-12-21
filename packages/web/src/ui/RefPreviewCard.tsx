/**
 * The card over a reference tag (T-556): hovering `T-42`, `D-12 §2` or `#dev:12` (or focusing it, or tapping it on a
 * touch screen) shows what it names, so a reader needs no click to tell the numbers in a message apart. A click
 * still opens it; on a touch screen the first tap shows the card, whose Open link opens it.
 */

import { PreviewCard } from "@base-ui/react/preview-card";
import { useQuery } from "@tanstack/react-query";
import { useContext, useMemo, useState, type ReactNode } from "react";

import { messageText } from "../messages/docReview.ts";
import { landDocSection, sectionLandingNote, sectionNumberOf } from "../docs/sectionLanding.ts";
import { extractDocOutline } from "../docs/toc.ts";
import {
  previewedMessage,
  previewLine,
  REF_PREVIEW_UNAVAILABLE,
  type PreviewMessage,
  type RefPreviewTarget,
} from "../messages/refPreview.ts";
import { statusLabel } from "../tasks/board.ts";
import { LINK } from "./bits.tsx";
import { POP, SURFACE } from "./kit.tsx";
import { SessionContext, useDoc, useSession, useTask } from "./session.ts";
import { PlaceLink } from "./TaskLink.tsx";
import { Who } from "./Who.tsx";

const DOC_STATUS = { working: "Working", settled: "Settled", archived: "Archived" } as const;

function Unavailable() {
  return <p className="text-sm text-ink-500 dark:text-ink-400">{REF_PREVIEW_UNAVAILABLE}</p>;
}

function Loading() {
  return <p className="text-sm text-ink-400 dark:text-ink-500">Loading…</p>;
}

/** One line of the card's head: the reference, then what state it is in. */
function Head({ label, state }: { readonly label: string; readonly state: string }) {
  return (
    <p className="flex items-baseline gap-2 text-xs text-ink-500 dark:text-ink-400">
      <span className="font-mono font-medium text-ink-700 dark:text-ink-200">{label}</span>
      <span data-ref-preview-state="">{state}</span>
    </p>
  );
}

function Title({ children }: { readonly children: ReactNode }) {
  return <p data-ref-preview-title="" className="mt-0.5 line-clamp-3 text-sm font-medium break-words text-ink-900 dark:text-ink-50">{children}</p>;
}

function TaskPreview({ taskRef }: { readonly taskRef: string }) {
  const task = useTask(taskRef);
  if (task.isPending) return <Loading />;
  if (task.data === undefined) return <Unavailable />;
  const { ref, title, assignee } = task.data.task;
  return (
    <>
      <Head label={ref} state={`${statusLabel(task.data.task)}${assignee === null ? "" : ` · @${assignee}`}`} />
      <Title>{title}</Title>
    </>
  );
}

function DocPreview({ docRef, section, heading }: { readonly docRef: string; readonly section?: string | undefined; readonly heading?: string | undefined }) {
  const doc = useDoc(docRef);
  const content = doc.data?.content;
  const landing = useMemo(
    () => (content === undefined || section === undefined ? undefined : landDocSection(extractDocOutline(content).headings, content, section, heading)),
    [content, section, heading],
  );
  if (doc.isPending) return <Loading />;
  if (doc.data === undefined) return <Unavailable />;
  const info = doc.data.doc;
  const note = sectionLandingNote(landing);
  const asked = sectionNumberOf(section);
  return (
    <>
      <Head label={info.ref} state={`${DOC_STATUS[info.status]} · v${info.version}`} />
      <Title>{info.title}</Title>
      {landing?.kind === "found" && (
        <p data-ref-preview-section="" className="mt-1.5 text-sm break-words text-ink-700 dark:text-ink-200">
          {landing.number === undefined ? "§" : `§${landing.number}`} {landing.heading.text}
          {asked !== undefined && landing.number !== undefined && landing.number !== asked && (
            <span className="text-ink-500 dark:text-ink-400"> (written as §{asked})</span>
          )}
        </p>
      )}
      {note !== undefined && (
        <p data-ref-preview-section="" className="mt-1.5 text-sm break-words text-amber-800 dark:text-amber-200">
          {note}
        </p>
      )}
    </>
  );
}

function MessagePreview({ message }: { readonly message: PreviewMessage }) {
  const { api } = useSession();
  const read = useQuery({
    queryKey: ["refPreview", "message", message.target, message.seq],
    // `peek`: a card marks nothing read (the client always asks so).
    queryFn: () => api.messages(message.target, { after: message.seq - 1, limit: 1 }),
    retry: false,
    staleTime: 60_000,
  });
  if (read.isPending) return <Loading />;
  const found = previewedMessage(read.data?.messages, message.seq);
  if (found === undefined) return <Unavailable />;
  return (
    <p data-ref-preview-message="" className="mt-1.5 text-sm break-words text-ink-700 dark:text-ink-200">
      <span className="text-ink-500 dark:text-ink-400">
        {message.reply ? `Reply ${message.seq}` : `Message ${message.seq}`} · <Who handle={found.sender_handle} />:
      </span>{" "}
      {previewLine(messageText(found))}
    </p>
  );
}

function RefPreviewBody({ target }: { readonly target: RefPreviewTarget }) {
  return (
    <>
      {target.task !== undefined && <TaskPreview taskRef={target.task} />}
      {target.doc !== undefined && <DocPreview docRef={target.doc} section={target.section} heading={target.heading} />}
      {target.message !== undefined && <MessagePreview message={target.message} />}
    </>
  );
}

/**
 * A reference tag with its card. Outside a signed-in page (static rendering) it is the plain tag.
 */
export function RefPreviewLink({
  href,
  pierRef,
  target,
  className,
  children,
}: {
  readonly href: string;
  readonly pierRef: string;
  readonly target: RefPreviewTarget;
  readonly className: string;
  readonly children: ReactNode;
}) {
  const session = useContext(SessionContext);
  const [open, setOpen] = useState(false);
  // Whether the last press on the tag was a touch, which then shows the card's Open link.
  const [touched, setTouched] = useState(false);
  if (session === undefined) {
    return (
      <PlaceLink href={href} data-pier-ref={pierRef} className={className}>
        {children}
      </PlaceLink>
    );
  }
  return (
    <PreviewCard.Root open={open} onOpenChange={setOpen}>
      <PreviewCard.Trigger
        delay={350}
        closeDelay={150}
        render={<PlaceLink href={href} data-pier-ref={pierRef} className={className} />}
        onPointerDown={(event) => {
          setTouched(event.pointerType === "touch");
        }}
        onClick={(event) => {
          // A touch screen has no hover: the first tap shows the card, whose Open link goes there.
          if (!touched || open) return;
          event.preventDefault();
          setOpen(true);
        }}
      >
        {children}
      </PreviewCard.Trigger>
      <PreviewCard.Portal>
        <PreviewCard.Positioner side="bottom" align="start" sideOffset={6} collisionPadding={8} className="z-50 outline-none">
          <PreviewCard.Popup
            data-ref-preview={pierRef}
            className={`${SURFACE} ${POP} w-[min(22rem,calc(100vw-1rem))] px-3 py-2.5`}
          >
            <RefPreviewBody target={target} />
            {touched && (
              <p className="mt-2 text-right">
                <PlaceLink href={href} className={`text-sm ${LINK}`} onClick={() => setOpen(false)}>
                  Open
                </PlaceLink>
              </p>
            )}
          </PreviewCard.Popup>
        </PreviewCard.Positioner>
      </PreviewCard.Portal>
    </PreviewCard.Root>
  );
}
