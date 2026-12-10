import { createContext, useContext, type MouseEvent, type ReactNode } from "react";

import { hashForTarget, isPlainLeftClick, placeFromHash, taskRefFromHref, threadOf } from "../routes.ts";

/**
 * When provided by a channel or the board, unmodified primary clicks on links
 * to standalone Task pages (`#/t/T-42`) open that Task in the right sidebar
 * instead, while modifier and middle clicks still open `#/t/T-42` as a full page.
 */
export const TaskSidebarContext = createContext<((taskRef: string, opener?: HTMLElement | null) => void) | undefined>(
  undefined,
);

export interface ThreadSidebarHandle {
  readonly channel: string;
  openThread(seq: number, opener?: HTMLElement | null): void;
}

/**
 * When provided by a channel, unmodified primary clicks on links to threads of
 * that channel (`#/c/dev%3A121`) open the thread sidebar in place while saving
 * the opener element for `Escape` focus restoration.
 */
export const ThreadSidebarContext = createContext<ThreadSidebarHandle | undefined>(undefined);

function threadFromHref(href: string | undefined): { readonly channel: string; readonly seq: number } | undefined {
  if (href === undefined || href.includes("?")) return undefined;
  const place = placeFromHash(href);
  if (place?.kind !== "conversation") return undefined;
  return threadOf(place.target);
}

/** An internal fragment link that opens a Task or same-channel Thread in the right sidebar when inside a channel or board. */
export function PlaceLink({
  href,
  className,
  title,
  "data-pier-ref": dataPierRef,
  "data-pier-mention": dataPierMention,
  "data-origin-task": dataOriginTask,
  children,
}: {
  readonly href: string;
  readonly className?: string | undefined;
  readonly title?: string | undefined;
  readonly "data-pier-ref"?: string | undefined;
  readonly "data-pier-mention"?: "other" | undefined;
  readonly "data-origin-task"?: string | undefined;
  readonly children?: ReactNode;
}) {
  const openTask = useContext(TaskSidebarContext);
  const threadSidebar = useContext(ThreadSidebarContext);
  const taskRef = openTask === undefined ? undefined : taskRefFromHref(href);
  const parsedThread = threadSidebar === undefined ? undefined : threadFromHref(href);
  const sameChannelThread =
    parsedThread !== undefined && threadSidebar !== undefined && parsedThread.channel === threadSidebar.channel
      ? parsedThread
      : undefined;

  const handleClick =
    taskRef !== undefined && openTask !== undefined
      ? (event: MouseEvent<HTMLAnchorElement>): void => {
          if (!isPlainLeftClick(event)) return;
          event.preventDefault();
          openTask(taskRef, event.currentTarget);
        }
      : sameChannelThread !== undefined && threadSidebar !== undefined
        ? (event: MouseEvent<HTMLAnchorElement>): void => {
            if (!isPlainLeftClick(event)) return;
            event.preventDefault();
            threadSidebar.openThread(sameChannelThread.seq, event.currentTarget);
          }
        : undefined;

  return (
    <a
      href={href}
      data-pier-ref={dataPierRef}
      data-pier-mention={dataPierMention}
      data-origin-task={dataOriginTask}
      title={title}
      className={className}
      onClick={handleClick}
    >
      {children}
    </a>
  );
}

/** A link to `taskRef` (`href="#/t/T-42"`) that opens in the right sidebar on plain left-click when available. */
export function TaskLink({
  taskRef,
  className,
  title,
  "data-pier-ref": dataPierRef,
  "data-origin-task": dataOriginTask,
  children,
}: {
  readonly taskRef: string;
  readonly className?: string | undefined;
  readonly title?: string | undefined;
  readonly "data-pier-ref"?: string | undefined;
  readonly "data-origin-task"?: string | undefined;
  readonly children?: ReactNode;
}) {
  const normalized = taskRef.toUpperCase();
  return (
    <PlaceLink
      href={hashForTarget(normalized)}
      className={className}
      title={title}
      data-pier-ref={dataPierRef}
      data-origin-task={dataOriginTask}
    >
      {children ?? normalized}
    </PlaceLink>
  );
}
