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
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { attachmentIdOf } from "@pier/shared/protocol";

import type { Api } from "../api/client.ts";
import {
  attachmentFilename,
  exceededDragThreshold,
  stepPreviewIndex,
  zoomScrollTarget,
  type PreviewImage,
} from "../messages/imagePreview.ts";
import { Icon } from "./bits.tsx";
import { reportFailure } from "./kit.tsx";
import { messageOf, useSession } from "./session.ts";

/** TanStack Query key for an attachment's authenticated `Blob`. */
export const attachmentQueryKey = (path: string) => ["attachment", attachmentIdOf(path)] as const;

/** Fetches an attachment's `Blob` once through the query cache. */
export function fetchAttachmentBlob(api: Api, queries: QueryClient, path: string): Promise<Blob> {
  return queries.fetchQuery({
    queryKey: attachmentQueryKey(path),
    queryFn: () => api.attachment(path),
    staleTime: Infinity,
  });
}

/** The cached `Content-Type` of an attachment that has already been fetched, if any. */
export function cachedAttachmentMime(queries: QueryClient, path: string): string | undefined {
  return queries.getQueryData<Blob>(attachmentQueryKey(path))?.type;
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
 * `path` changes so a revoked URL is never painted for a frame.
 */
export function useAttachmentObjectUrl(
  path: string | undefined,
  wanted: boolean,
): { readonly url: string | undefined; readonly error: unknown } {
  const { api } = useSession();
  const blob = useQuery({
    queryKey: path === undefined ? ["attachment", undefined] : attachmentQueryKey(path),
    queryFn: () => {
      if (path === undefined) throw new Error("Missing attachment path.");
      return api.attachment(path);
    },
    enabled: wanted && path !== undefined,
    staleTime: Infinity,
  });
  const [created, setCreated] = useState<{ readonly blob: Blob; readonly url: string }>();
  useEffect(() => {
    if (blob.data === undefined) {
      setCreated(undefined);
      return undefined;
    }
    const url = URL.createObjectURL(blob.data);
    setCreated({ blob: blob.data, url });
    return () => URL.revokeObjectURL(url);
  }, [blob.data]);
  return {
    url: created !== undefined && created.blob === blob.data ? created.url : undefined,
    error: blob.error,
  };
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

interface StageGesture {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly scrollLeft: number;
  readonly scrollTop: number;
  readonly startedOnBackdrop: boolean;
  dragged: boolean;
}

const TOOLBAR_BUTTON =
  "inline-flex h-7 shrink-0 items-center justify-center gap-1.5 rounded-md border border-white/15 bg-white/10 px-2.5 text-xs font-medium text-ink-50 transition-colors hover:bg-white/20 disabled:cursor-not-allowed disabled:opacity-40";
const TOOLBAR_ICON_BUTTON =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-ink-200 transition-colors hover:bg-white/15 hover:text-white disabled:cursor-not-allowed disabled:opacity-40";
const NAV_BUTTON =
  "absolute top-1/2 z-10 inline-flex size-8 -translate-y-1/2 items-center justify-center rounded-md border border-white/15 bg-ink-950/75 text-ink-50 shadow-md backdrop-blur-xs transition-colors sm:size-9";

/** Hosts the single modal image preview shared across messages, Tasks and Docs. */
export function ImagePreviewProvider({ children }: { readonly children: ReactNode }) {
  const { api } = useSession();
  const queries = useQueryClient();
  const [active, setActive] = useState<ActivePreview>();
  const [mode, setMode] = useState<"fit" | "actual">("fit");
  const [zoomFocus, setZoomFocus] = useState({ x: 0.5, y: 0.5 });
  const [decodeFailed, setDecodeFailed] = useState(false);
  const [saving, setSaving] = useState(false);

  const openerRef = useRef<HTMLElement | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const gestureRef = useRef<StageGesture | undefined>(undefined);
  const suppressNextClickRef = useRef(false);
  const lastPressedBackdropRef = useRef(false);

  const open = useCallback((items: readonly PreviewImage[], index: number, opener?: HTMLElement | null) => {
    if (items.length === 0) return;
    const bounded = Math.min(items.length - 1, Math.max(0, index));
    openerRef.current = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setMode("fit");
    setZoomFocus({ x: 0.5, y: 0.5 });
    setDecodeFailed(false);
    setActive({ items, index: bounded });
  }, []);

  const close = useCallback(() => setActive(undefined), []);

  const controller = useMemo<ImagePreviewController>(() => ({ open }), [open]);

  const items = active?.items ?? [];
  const index = active?.index ?? 0;
  const current = items[index];
  const multiple = items.length > 1;
  const atFirst = index <= 0;
  const atLast = index >= items.length - 1;

  const { url, error } = useAttachmentObjectUrl(current?.path, active !== undefined);

  const step = useCallback(
    (delta: -1 | 1) => {
      setActive((now) => {
        if (now === undefined || now.items.length <= 1) return now;
        const next = stepPreviewIndex(now.index, now.items.length, delta);
        if (next === now.index) return now;
        setMode("fit");
        setZoomFocus({ x: 0.5, y: 0.5 });
        setDecodeFailed(false);
        return { ...now, index: next };
      });
    },
    [],
  );

  useLayoutEffect(() => {
    if (mode !== "actual") return;
    const stage = stageRef.current;
    const image = imgRef.current;
    if (stage === null || image === null) return;
    const target = zoomScrollTarget({
      stageWidth: stage.clientWidth,
      stageHeight: stage.clientHeight,
      imageLeft: image.offsetLeft,
      imageTop: image.offsetTop,
      imageWidth: image.offsetWidth,
      imageHeight: image.offsetHeight,
      focusX: zoomFocus.x,
      focusY: zoomFocus.y,
    });
    stage.scrollLeft = target.left;
    stage.scrollTop = target.top;
  }, [mode, url, zoomFocus]);

  const toggleZoom = (focusX = 0.5, focusY = 0.5): void => {
    if (mode === "fit") {
      setZoomFocus({ x: focusX, y: focusY });
      setMode("actual");
    } else {
      setMode("fit");
    }
  };

  const downloadCurrent = async (): Promise<void> => {
    if (current === undefined || saving) return;
    setSaving(true);
    try {
      await fetchAndSaveAttachment(api, queries, current.path, current.filename);
    } catch (failure) {
      reportFailure(`Could not download ${current.filename}`, messageOf(failure));
    } finally {
      setSaving(false);
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!multiple || event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      step(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      step(1);
    }
  };

  const onStagePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    const onBackdrop = event.target === event.currentTarget;
    lastPressedBackdropRef.current = onBackdrop;
    suppressNextClickRef.current = false;
    if (mode !== "actual" || event.button !== 0 || event.pointerType === "touch") {
      gestureRef.current = undefined;
      return;
    }
    const stage = stageRef.current;
    if (stage === null) return;
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      scrollLeft: stage.scrollLeft,
      scrollTop: stage.scrollTop,
      startedOnBackdrop: onBackdrop,
      dragged: false,
    };
  };

  const onStagePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const gesture = gestureRef.current;
    const stage = stageRef.current;
    if (gesture === undefined || stage === null || gesture.pointerId !== event.pointerId) return;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (!gesture.dragged) {
      if (!exceededDragThreshold(dx, dy)) return;
      gesture.dragged = true;
      suppressNextClickRef.current = true;
      stage.setPointerCapture(event.pointerId);
    }
    stage.scrollLeft = gesture.scrollLeft - dx;
    stage.scrollTop = gesture.scrollTop - dy;
  };

  const endGesture = (event: PointerEvent<HTMLDivElement>): void => {
    const gesture = gestureRef.current;
    if (gesture === undefined || gesture.pointerId !== event.pointerId) return;
    if (gesture.dragged && event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    gestureRef.current = undefined;
  };

  const onStageClick = (event: MouseEvent<HTMLDivElement>): void => {
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (event.target === event.currentTarget && lastPressedBackdropRef.current) {
      close();
    }
  };

  const onImageClick = (event: MouseEvent<HTMLImageElement>): void => {
    event.stopPropagation();
    if (suppressNextClickRef.current) {
      suppressNextClickRef.current = false;
      return;
    }
    if (mode === "fit") {
      const rect = event.currentTarget.getBoundingClientRect();
      const fx = rect.width > 0 ? (event.clientX - rect.left) / rect.width : 0.5;
      const fy = rect.height > 0 ? (event.clientY - rect.top) / rect.height : 0.5;
      toggleZoom(fx, fy);
    } else {
      toggleZoom();
    }
  };

  const problem = error !== null ? messageOf(error) : decodeFailed ? `Could not display ${current?.filename ?? "this image"}.` : undefined;

  return (
    <ImagePreviewContext value={controller}>
      {children}
      <Dialog.Root
        open={active !== undefined}
        onOpenChange={(nextOpen) => {
          if (!nextOpen) close();
        }}
      >
        <Dialog.Portal>
          <Dialog.Backdrop className="fixed inset-0 z-50 bg-ink-950/85 backdrop-blur-[2px] transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0" />
          <Dialog.Popup
            aria-modal="true"
            initialFocus={closeRef}
            finalFocus={() => (openerRef.current?.isConnected === true ? openerRef.current : true)}
            onKeyDown={onKeyDown}
            className="fixed inset-x-0 top-[var(--app-offset-top,0px)] z-50 flex h-[var(--app-height,100dvh)] flex-col overscroll-contain pb-[var(--safe-bottom)] text-ink-50 outline-none transition-opacity duration-150 data-ending-style:opacity-0 data-starting-style:opacity-0"
          >
            <header className="flex min-h-12 shrink-0 items-center gap-2 border-b border-white/10 bg-ink-950/85 pt-[calc(0.5rem+var(--safe-top))] pr-[calc(0.75rem+var(--safe-right))] pb-2 pl-[calc(0.75rem+var(--safe-left))] sm:pr-[calc(1rem+var(--safe-right))] sm:pl-[calc(1rem+var(--safe-left))]">
              <Dialog.Title
                title={current?.filename}
                className="min-w-0 flex-1 truncate font-mono text-xs font-medium text-ink-50 sm:text-sm"
              >
                {current?.filename ?? "Image preview"}
              </Dialog.Title>
              {multiple && (
                <span aria-live="polite" className="shrink-0 px-1 font-mono text-xs text-ink-300 tabular-nums">
                  {index + 1} / {items.length}
                </span>
              )}
              <div className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  disabled={url === undefined || problem !== undefined}
                  aria-pressed={mode === "actual"}
                  aria-label={mode === "fit" ? "Actual size" : "Fit to window"}
                  onClick={() => toggleZoom()}
                  className={TOOLBAR_BUTTON}
                >
                  <span className="sm:hidden">{mode === "fit" ? "1:1" : "Fit"}</span>
                  <span className="hidden sm:inline">{mode === "fit" ? "Actual size" : "Fit to window"}</span>
                </button>
                <button
                  type="button"
                  disabled={saving || current === undefined}
                  aria-label={current === undefined ? "Download" : `Download ${current.filename}`}
                  onClick={() => void downloadCurrent()}
                  className={TOOLBAR_BUTTON}
                >
                  <Icon name="download" className="size-4" />
                  <span className="hidden sm:inline">Download</span>
                </button>
                <Dialog.Close ref={closeRef} aria-label="Close preview" className={TOOLBAR_ICON_BUTTON}>
                  <Icon name="close" className="size-4" />
                </Dialog.Close>
              </div>
            </header>

            <div className="relative flex min-h-0 flex-1">
              <div
                ref={stageRef}
                onPointerDown={onStagePointerDown}
                onPointerMove={onStagePointerMove}
                onPointerUp={endGesture}
                onPointerCancel={endGesture}
                onClick={onStageClick}
                className={`flex min-h-0 flex-1 overscroll-contain p-3 select-none sm:p-6 ${mode === "actual" ? "overflow-auto" : "overflow-hidden"}`}
              >
                {problem !== undefined ? (
                  <p role="alert" className="m-auto rounded-lg border border-white/15 bg-ink-900/90 px-4 py-3 text-center text-sm text-red-300">
                    {problem}
                  </p>
                ) : url === undefined || current === undefined ? (
                  <p className="m-auto text-sm text-ink-300">Loading…</p>
                ) : (
                  <img
                    key={current.path}
                    ref={imgRef}
                    src={url}
                    alt={current.alt}
                    draggable={false}
                    onLoad={() => setDecodeFailed(false)}
                    onError={() => setDecodeFailed(true)}
                    onClick={onImageClick}
                    className={
                      mode === "fit"
                        ? "m-auto block h-auto max-h-[calc(var(--app-height,100dvh)-5rem)] w-auto max-w-[calc(100vw-1.5rem)] shrink-0 cursor-zoom-in rounded-sm shadow-2xl select-none sm:max-h-[calc(var(--app-height,100dvh)-6.5rem)] sm:max-w-[calc(100vw-3rem)]"
                        : "m-auto block h-auto max-h-none w-auto max-w-none shrink-0 cursor-grab rounded-sm shadow-2xl select-none active:cursor-grabbing"
                    }
                  />
                )}
              </div>

              {multiple && (
                <>
                  <button
                    type="button"
                    aria-label="Previous image"
                    aria-disabled={atFirst}
                    onClick={() => {
                      if (!atFirst) step(-1);
                    }}
                    className={`${NAV_BUTTON} left-2 sm:left-4 ${atFirst ? "cursor-default opacity-30" : "hover:bg-ink-900"}`}
                  >
                    <Icon name="back" className="size-5" />
                  </button>
                  <button
                    type="button"
                    aria-label="Next image"
                    aria-disabled={atLast}
                    onClick={() => {
                      if (!atLast) step(1);
                    }}
                    className={`${NAV_BUTTON} right-2 sm:right-4 ${atLast ? "cursor-default opacity-30" : "hover:bg-ink-900"}`}
                  >
                    <Icon name="next" className="size-5" />
                  </button>
                </>
              )}
            </div>
          </Dialog.Popup>
        </Dialog.Portal>
      </Dialog.Root>
    </ImagePreviewContext>
  );
}
