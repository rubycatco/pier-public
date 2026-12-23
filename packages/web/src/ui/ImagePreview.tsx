import { Dialog } from "@base-ui/react/dialog";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useEffectEvent,
  type RefObject,
  type ReactNode,
} from "react";

import { attachmentIdOf, attachmentPreviewPath } from "@pier/shared/protocol";

import type { Api } from "../api/client.ts";
import {
  attachmentFilename,
  stepPreviewIndex,
  type PreviewImage,
} from "../messages/imagePreview.ts";
import { Icon } from "./bits.tsx";
import { useImageZoom } from "./useImageZoom.ts";
import { reportFailure } from "./kit.tsx";
import { messageOf, useSession } from "./session.ts";

/** TanStack Query key for an attachment's authenticated `Blob`, or for the smaller copy shown in place (T-822). */
export const attachmentQueryKey = (path: string, preview = false) =>
  preview ? (["attachment", attachmentIdOf(path), "preview"] as const) : (["attachment", attachmentIdOf(path)] as const);

/** Fetches an attachment's `Blob` once through the query cache. */
export function fetchAttachmentBlob(api: Api, queries: QueryClient, path: string): Promise<Blob> {
  return queries.fetchQuery({
    queryKey: attachmentQueryKey(path),
    queryFn: () => api.attachment(path),
    staleTime: Infinity,
  });
}

/** The cached `Content-Type` of an attachment that has already been fetched, or shown in place, if any. */
export function cachedAttachmentMime(queries: QueryClient, path: string): string | undefined {
  return (queries.getQueryData<Blob>(attachmentQueryKey(path)) ?? queries.getQueryData<Blob>(attachmentQueryKey(path, true)))?.type;
}

/** Saves a `Blob` to disk under `filename` without opening a tab. */
export function saveBlobAs(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/** Fetches (or reuses) an attachment's `Blob` and saves it under its name. */
export async function fetchAndSaveAttachment(
  api: Api,
  queries: QueryClient,
  path: string,
  fallbackName = "file",
): Promise<void> {
  const blob = await fetchAttachmentBlob(api, queries, path);
  saveBlobAs(blob, attachmentFilename(path, fallbackName));
}

/**
 * An attachment's bytes, fetched with the session's credentials, as an object
 * URL usable only by `<img>` on this page. Returns `undefined` immediately when
 * `path` changes so a revoked URL is never painted for a frame. With `preview`,
 * the smaller copy a picture is shown in place with.
 */
export function useAttachmentObjectUrl(
  path: string | undefined,
  wanted: boolean,
  preview = false,
): { readonly url: string | undefined; readonly error: unknown } {
  const { api } = useSession();
  const blob = useQuery({
    queryKey: path === undefined ? ["attachment", undefined] : attachmentQueryKey(path, preview),
    queryFn: () => {
      if (path === undefined) throw new Error("Missing attachment path.");
      return api.attachment(preview ? attachmentPreviewPath(path) : path);
    },
    enabled: wanted && path !== undefined,
    staleTime: Infinity,
  });
  return { url: useBlobUrl(blob.data), error: blob.error };
}

export function useBlobUrl(data: Blob | undefined): string | undefined {
  const [created, setCreated] = useState<{ readonly blob: Blob; readonly url: string }>();
  useEffect(() => {
    if (data === undefined) {
      setCreated(undefined);
      return undefined;
    }
    const url = URL.createObjectURL(data);
    setCreated({ blob: data, url });
    return () => URL.revokeObjectURL(url);
  }, [data]);
  return created !== undefined && created.blob === data ? created.url : undefined;
}

/**
 * True once the element of `ref` has come near the visible part of the scroller around it that matches `scroller`,
 * or at once without one. Native lazy loading only sees a blob URL, so a picture in a long list waits for this
 * before its download.
 */
export function useNearby(ref: RefObject<HTMLElement | null>, scroller: string): boolean {
  const [nearby, setNearby] = useState(false);
  useEffect(() => {
    const element = ref.current;
    const root = element?.closest(scroller);
    if (!element || !root) {
      setNearby(true);
      return;
    }
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        setNearby(true);
      }
    }, { root, rootMargin: "480px 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref, scroller]);
  return nearby;
}

export interface ImagePreviewController {
  open(items: readonly PreviewImage[], index: number, opener?: HTMLElement | null): void;
}

const ImagePreviewContext = createContext<ImagePreviewController | undefined>(undefined);

export function useImagePreview(): ImagePreviewController | undefined {
  return useContext(ImagePreviewContext);
}

interface ActivePreview {
  readonly items: readonly PreviewImage[];
  readonly index: number;
}

const TOOL =
  "inline-flex h-8 min-w-8 shrink-0 items-center justify-center rounded-md text-ink-100 hover:bg-white/15 focus-visible:outline-solid disabled:opacity-40";
const NAV =
  "inline-flex size-9 shrink-0 items-center justify-center rounded-md border border-white/15 bg-white/10 hover:bg-white/20 disabled:opacity-30";

function PreviewThumbnail({ item, selected, choose }: {
  readonly item: PreviewImage;
  readonly selected: boolean;
  readonly choose: () => void;
}) {
  // Reuse the Markdown image's cache entries without initiating downloads for unseen links.
  const { url: shown } = useAttachmentObjectUrl(item.path, false, true);
  const { url: original } = useAttachmentObjectUrl(item.path, false);
  const url = shown ?? original;
  const ref = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (selected) ref.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [selected]);
  return (
    <button
      ref={ref}
      type="button"
      aria-label={`Show ${item.filename}`}
      aria-current={selected}
      title={item.filename}
      onClick={choose}
      className={`grid h-11 w-[54px] shrink-0 place-items-center overflow-hidden rounded-md bg-white/10 sm:w-[60px] ${selected ? "ring-2 ring-signal-300 ring-offset-2 ring-offset-ink-950" : "ring-1 ring-white/20 hover:ring-white/60"}`}
    >
      {url ? <img src={url} alt="" className="size-full object-cover object-top" /> : <Icon name="docs" />}
    </button>
  );
}

function PreviewBody({ active, choose, close, closeRef }: {
  readonly active: ActivePreview;
  readonly choose: (index: number) => void;
  readonly close: () => void;
  readonly closeRef: RefObject<HTMLButtonElement | null>;
}) {
  const { api } = useSession();
  const queries = useQueryClient();
  const { index, items } = active;
  const current = items[index]!;
  const multiple = items.length > 1;
  const step = (delta: -1 | 1) => choose(stepPreviewIndex(index, items.length, delta));
  const { url, error } = useAttachmentObjectUrl(current.path, true);
  // The smaller copy already shown in place stands in, still, until the full picture arrives.
  const { url: placeholder } = useAttachmentObjectUrl(current.path, false, true);
  const [failedUrl, setFailedUrl] = useState<string>();
  const [saving, setSaving] = useState(false);
  const zoom = useImageZoom(`${index}:${url ?? ""}`, step, close);
  const problem = error !== null ? messageOf(error) :
    url && failedUrl === url ? `Could not display ${current.filename}.` : undefined;

  const downloadCurrent = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await fetchAndSaveAttachment(api, queries, current.path, current.filename);
    } catch (failure) {
      reportFailure(`Could not download ${current.filename}`, messageOf(failure));
    } finally {
      setSaving(false);
    }
  };
  // WebKit can leave focus on the dialog itself after clicking a toolbar button.
  const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
    switch (event.key) {
      case "ArrowLeft": step(-1); break;
      case "ArrowRight": step(1); break;
      case "+":
      case "=": zoom.increase(); break;
      case "-": zoom.decrease(); break;
      case "0": zoom.reset(); break;
      default: return;
    }
    event.preventDefault();
    event.stopPropagation();
  });
  useEffect(() => {
    const dialog = closeRef.current?.closest<HTMLElement>('[role="dialog"]');
    dialog?.addEventListener("keydown", onKeyDown, true);
    return () => dialog?.removeEventListener("keydown", onKeyDown, true);
  }, [closeRef]);
  const nav = (direction: -1 | 1, position: string) => (
    <button
      type="button"
      className={`${NAV} ${position}`}
      aria-label={direction === 1 ? "Next image" : "Previous image"}
      disabled={direction === 1 ? index === items.length - 1 : index === 0}
      onClick={() => step(direction)}
    >
      <Icon name={direction === 1 ? "next" : "back"} className="size-5" />
    </button>
  );

  return (
    <>
      <header className="flex min-h-12 shrink-0 items-center gap-2 border-b border-white/10 pt-[calc(0.5rem+var(--safe-top))] pr-[calc(0.5rem+var(--safe-right))] pb-2 pl-[calc(0.75rem+var(--safe-left))] sm:gap-3 sm:px-4">
        <Dialog.Title title={current.filename} className="min-w-0 truncate text-sm font-semibold">
          {current.filename}
        </Dialog.Title>
        {multiple && <span aria-live="polite" className="shrink-0 text-xs text-ink-300 tabular-nums">{index + 1} / {items.length}</span>}
        <div className="ml-auto flex shrink-0 items-center sm:gap-1">
          <button type="button" className={TOOL} aria-label="Zoom out" disabled={zoom.fit} onClick={zoom.decrease}>
            <Icon name="minus" />
          </button>
          <button type="button" className={`${TOOL} px-0.5 text-xs tabular-nums`} aria-label="Reset zoom" disabled={zoom.percent === undefined} onClick={zoom.reset}>
            {zoom.percent === undefined ? "…" : `${zoom.percent}%`}
          </button>
          <button type="button" className={TOOL} aria-label="Zoom in" disabled={zoom.percent === undefined || zoom.max} onClick={zoom.increase}>
            <Icon name="plus" />
          </button>
          <button
            type="button"
            className={`${TOOL} border border-white/15 bg-white/10 px-2 text-xs font-medium max-sm:hidden`}
            disabled={zoom.percent === undefined || (zoom.fit && zoom.percent === 100)}
            onClick={zoom.actual}
          >
            {zoom.fit ? "Actual size" : "Fit to window"}
          </button>
          <span className="mx-1 h-4 w-px bg-white/20" />
          <button type="button" className={TOOL} aria-label={`Download ${current.filename}`} disabled={saving} onClick={() => void downloadCurrent()}>
            <Icon name="download" className="size-[18px]" />
          </button>
          <Dialog.Close ref={closeRef} aria-label="Close preview" className={TOOL}>
            <Icon name="close" className="size-[18px]" />
          </Dialog.Close>
        </div>
      </header>
      <div className="relative flex min-h-0 flex-1 px-[max(8px,var(--safe-left))] py-2 sm:px-16 sm:pt-3">
        {multiple && nav(-1, "absolute top-1/2 left-4 -translate-y-1/2 max-sm:hidden")}
        <div
          {...zoom.stageProps}
          data-image-stage
          className="flex min-w-0 flex-1 touch-none items-center justify-center overflow-hidden select-none"
        >
          {problem !== undefined ? (
            <p role="alert" className="max-w-full rounded-lg bg-ink-900 px-4 py-3 text-center text-sm wrap-anywhere text-amber-300">{problem}</p>
          ) : !url ? (
            placeholder ? (
              <img
                src={placeholder}
                alt={current.alt}
                aria-busy="true"
                draggable={false}
                className="block max-h-full max-w-full shrink-0 rounded-sm object-contain shadow-2xl"
              />
            ) : (
              <p className="text-sm text-ink-300">Loading…</p>
            )
          ) : (
            <img
              key={url}
              ref={zoom.imgRef}
              src={url}
              alt={current.alt}
              draggable={false}
              onError={() => setFailedUrl(url)}
              style={zoom.style}
              className={`block max-h-full max-w-full shrink-0 rounded-sm object-contain shadow-2xl ${zoom.fit ? "cursor-zoom-in" : "cursor-grab active:cursor-grabbing"}`}
            />
          )}
        </div>
        {multiple && nav(1, "absolute top-1/2 right-4 -translate-y-1/2 max-sm:hidden")}
      </div>
      {multiple && (
        <div className="flex shrink-0 items-center justify-center gap-2 px-3 pb-2">
          {nav(-1, "sm:hidden")}
          <div aria-label="Images" role="group" className="flex min-w-0 snap-x gap-3 overflow-x-auto overscroll-x-contain scroll-px-2 p-3 [scrollbar-width:none]">
            {items.map((item, position) => (
              <PreviewThumbnail key={`${position}:${item.path}`} item={item} selected={position === index} choose={() => choose(position)} />
            ))}
          </div>
          {nav(1, "sm:hidden")}
        </div>
      )}
    </>
  );
}

/** Hosts the single modal image preview shared across messages, Tasks and Docs. */
export function ImagePreviewProvider({ children }: { readonly children: ReactNode }) {
  const [active, setActive] = useState<ActivePreview>();
  const openerRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const open = useCallback((items: readonly PreviewImage[], index: number, opener?: HTMLElement | null) => {
    if (items.length === 0) return;
    openerRef.current = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setActive({ items, index: Math.min(items.length - 1, Math.max(0, index)) });
  }, []);
  const controller = useMemo<ImagePreviewController>(() => ({ open }), [open]);
  const close = useCallback(() => setActive(undefined), []);
  useEffect(() => {
    if (!active) return;
    window.addEventListener("popstate", close);
    window.addEventListener("hashchange", close);
    return () => {
      window.removeEventListener("popstate", close);
      window.removeEventListener("hashchange", close);
    };
  }, [active, close]);

  return (
    <ImagePreviewContext value={controller}>
      {children}
      <Dialog.Root open={active !== undefined} onOpenChange={(next) => { if (!next) close(); }}>
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-50 bg-ink-950/90" />
          <Dialog.Popup
            aria-modal="true"
            initialFocus={closeRef}
            finalFocus={() => (openerRef.current?.isConnected === true ? openerRef.current : true)}
            className="fixed inset-x-0 top-[var(--app-offset-top,0px)] z-50 flex h-[var(--app-height,100dvh)] flex-col overscroll-contain bg-ink-950 pb-[var(--safe-bottom)] text-ink-50 outline-none"
          >
            {active && (
              <PreviewBody
                active={active}
                choose={(index) => setActive({ ...active, index })}
                close={close}
                closeRef={closeRef}
              />
            )}
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </ImagePreviewContext>
  );
}
