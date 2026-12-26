/**
 * The card over a reference tag (T-556): hovering `T-42`, `D-12 §2` or `#dev:12` (or focusing it, or tapping it on a
 * touch screen) shows what it names, so a reader needs no click to tell the numbers in a message apart. For a
 * section it is the beginning of the section itself (T-1724). A click still opens it; on a touch screen the first tap
 * shows the card, whose Open link opens it.
 */

import { PreviewCard } from "@base-ui/react/preview-card";
import { useQuery } from "@tanstack/react-query";
import { useContext, useRef, useState, type ReactNode } from "react";

import { LINK, OUTLINE_BUTTON } from "@pier/design/bits";
import { POP, SURFACE } from "@pier/design/kit";

import { DocUnderContext, type UnderItem } from "../docs/docUnder.ts";
import { messageText } from "../messages/docReview.ts";
import {
  previewedMessage,
  previewLine,
  REF_PREVIEW_UNAVAILABLE,
  type PreviewMessage,
  type RefPreviewTarget,
} from "../messages/refPreview.ts";
import { isPlainLeftClick } from "../routes.ts";
import { statusLabel } from "../tasks/board.ts";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { SessionContext, useDoc, useSession, useTask } from "./session.ts";
import { PlaceLink } from "./TaskLink.tsx";
import { Who } from "./Who.tsx";
import { RefMarksContext, RefStub } from "./RefStub.tsx";

const RefSection = createLazyComponent(async () => (await import("./RefSection.tsx")).RefSection);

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
      <RefStub text={label} />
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

function DocPreview({ docRef, section, heading, onFound }: {
  readonly docRef: string;
  readonly section?: string | undefined;
  readonly heading?: string | undefined;
  onFound(found: boolean): void;
}) {
  const doc = useDoc(docRef);
  if (doc.isPending) return <Loading />;
  if (doc.data === undefined) return <Unavailable />;
  const info = doc.data.doc;
  return (
    <>
      <Head label={info.ref} state={`${DOC_STATUS[info.status]} · v${info.version}`} />
      <Title>{info.title}</Title>
      {section !== undefined && (
        <LazySlot resetKey={docRef} fallback={null}>
          <RefSection content={doc.data.content} section={section} heading={heading} onFound={onFound} />
        </LazySlot>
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

function RefPreviewBody({ target, onFound }: { readonly target: RefPreviewTarget; onFound(found: boolean): void }) {
  return (
    <>
      {target.task !== undefined && <TaskPreview taskRef={target.task} />}
      {target.doc !== undefined && <DocPreview docRef={target.doc} section={target.section} heading={target.heading} onFound={onFound} />}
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
  // In a Doc's text, the section can open under the line the tag is in (T-1724).
  const under = useContext(DocUnderContext);
  const tag = useRef<HTMLAnchorElement>(null);
  const [found, setFound] = useState(false);
  const item = found && target.doc !== undefined && target.section !== undefined
    ? { kind: "section" as const, docRef: target.doc, section: target.section, heading: target.heading } : undefined;
  // There too, a Task that waits on the reader is answered under the line (T-1725); any other opens as everywhere.
  const marks = useContext(RefMarksContext);
  const waiting = (): UnderItem | undefined => {
    if (under === undefined || target.task === undefined || target.message !== undefined) return undefined;
    const requests = marks?.markOf(target.task)?.requests;
    const task = { kind: "task" as const, taskRef: target.task, requests: requests ?? [] };
    return requests !== undefined || under.isOpen(tag.current, task) ? task : undefined;
  };
  if (session === undefined) {
    return (
      <PlaceLink href={href} data-pier-ref={pierRef} className={className}>
        {children}
      </PlaceLink>
    );
  }
  return (
    <PreviewCard.Root
      open={open}
      onOpenChange={(next) => {
        // What is open under the line says all the card would.
        const task = next ? waiting() : undefined;
        setOpen(next && (task === undefined || under?.isOpen(tag.current, task) !== true));
      }}
    >
      <PreviewCard.Trigger
        delay={350}
        closeDelay={150}
        render={<PlaceLink ref={tag} href={href} data-pier-ref={pierRef} className={className} />}
        onPointerDown={(event) => {
          setTouched(event.pointerType === "touch");
        }}
        onClick={(event) => {
          const task = isPlainLeftClick(event) ? waiting() : undefined;
          if (task !== undefined) {
            event.preventDefault();
            setOpen(false);
            // The second click of a double click would close it again.
            if (event.detail < 2) under!.toggle(event.currentTarget, task);
            return;
          }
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
            className={`${SURFACE} ${POP} ${target.section === undefined ? "w-[min(22rem,calc(100vw-1rem))]" : "w-[min(30rem,calc(100vw-1rem))]"} px-3 py-2.5`}
          >
            <RefPreviewBody target={target} onFound={setFound} />
            {(touched || (under && item)) && (
              <p className="mt-2 flex items-center gap-2">
                {under && item && (
                  <button
                    type="button"
                    className={`${OUTLINE_BUTTON} pointer-coarse:min-h-11`}
                    onClick={() => {
                      setOpen(false);
                      if (tag.current) under.toggle(tag.current, item);
                    }}
                  >
                    {under.isOpen(tag.current, item) ? "Close under this line" : "Show under this line"}
                  </button>
                )}
                {touched && (
                  <PlaceLink href={href} className={`ml-auto text-sm ${LINK}`} onClick={() => setOpen(false)}>
                    Open
                  </PlaceLink>
                )}
              </p>
            )}
          </PreviewCard.Popup>
        </PreviewCard.Positioner>
      </PreviewCard.Portal>
    </PreviewCard.Root>
  );
}
