import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

import { attachmentIdOf, MAX_ATTACHMENT_BYTES } from "@pier/shared/protocol";

import {
  attachmentFilename,
  isAttachmentPath,
  isDownloadClick,
  isPreviewableImageMime,
  type MarkdownAttachmentScope,
} from "../messages/imagePreview.ts";
import type { Timeline } from "../messages/timeline.ts";
import { attachmentType } from "../messages/messageAttachments.ts";
import { Icon, ICON_BUTTON } from "./bits.tsx";
import {
  attachmentQueryKey,
  cachedAttachmentMime,
  fetchAndSaveAttachment,
  fetchAttachmentBlob,
  saveBlobAs,
  useAttachmentObjectUrl,
  useImagePreview,
} from "./ImagePreview.tsx";
import { Tip } from "./kit.tsx";
import { messageOf, useSession } from "./session.ts";

export { isAttachmentPath };

// Old uploads have no dimensions on the server. Reuse theirs while the session holds the preview blob.
const measuredSizes = new WeakMap<Blob, { width: number; height: number }>();
export const ImageSizesContext = createContext<Timeline["image_sizes"]>(undefined);

/** Connects rendered attachment elements to their enclosing `<Markdown>` block's gallery order. */
export const MarkdownAttachmentContext = createContext<MarkdownAttachmentScope | undefined>(undefined);

/** Uploads each file to `to`, in order, and returns the Markdown that links them, one per line. */
export function useAttach(to: string) {
  const { api } = useSession();
  const [busy, setBusy] = useState(false);
  // A paste or drop may start a batch while another is uploading: busy until the last one ends.
  const pending = useRef(0);
  const [problem, setProblem] = useState<string>();
  const attach = async (files: readonly File[]): Promise<string | undefined> => {
    if (files.length === 0) return undefined;
    const tooLarge = files.find((file) => file.size > MAX_ATTACHMENT_BYTES);
    if (tooLarge !== undefined) {
      setProblem(`${tooLarge.name} is larger than ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB.`);
      return undefined;
    }
    pending.current += 1;
    setBusy(true);
    setProblem(undefined);
    try {
      const lines: string[] = [];
      for (const file of files) lines.push((await api.attach(to, file)).attachment.markdown);
      return lines.join("\n");
    } catch (error) {
      setProblem(`Not attached: ${messageOf(error)}`);
      return undefined;
    } finally {
      pending.current -= 1;
      setBusy(pending.current > 0);
    }
  };
  return { attach, busy, problem };
}

/** A button that picks files and hands them over. */
export function AttachButton({ busy, disabled = false, onFiles }: { readonly busy: boolean; readonly disabled?: boolean; onFiles(files: File[]): void }) {
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        onChange={(event) => {
          onFiles([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
      />
      <Tip label={busy ? "Attaching…" : "Attach files"}>
        <button type="button" className={ICON_BUTTON} disabled={busy || disabled} aria-label="Attach files" onClick={() => input.current?.click()}>
          {busy ? <span className="size-3.5 animate-spin rounded-full border-2 border-ink-300 border-t-ink-600" /> : <Icon name="attach" />}
        </button>
      </Tip>
    </>
  );
}

/**
 * A link to an attachment. A plain click previews the attachment when its MIME
 * type is a supported image and saves it otherwise; Cmd/Ctrl-click and
 * middle-click always save it without opening a tab.
 */
export function AttachmentLink({
  href,
  card,
  children,
  node,
}: {
  readonly href: string;
  readonly card?: boolean;
  readonly children: ReactNode;
  readonly node?: object | undefined;
}) {
  const { api } = useSession();
  const queries = useQueryClient();
  const preview = useImagePreview();
  const scope = useContext(MarkdownAttachmentContext);
  const [problem, setProblem] = useState<string>();

  const save = async (): Promise<void> => {
    try {
      await fetchAndSaveAttachment(api, queries, href, "file");
      setProblem(undefined);
    } catch (error) {
      setProblem(messageOf(error));
    }
  };

  const openOrSave = async (opener: HTMLElement): Promise<void> => {
    try {
      const blob = await fetchAttachmentBlob(api, queries, href);
      setProblem(undefined);
      const filename = attachmentFilename(href, "file");
      if (preview !== undefined && isPreviewableImageMime(blob.type)) {
        const fallback = { path: href, filename, alt: filename };
        const gallery =
          scope?.resolveGallery(node, fallback, (path) => cachedAttachmentMime(queries, path)) ?? {
            items: [fallback],
            index: 0,
          };
        preview.open(gallery.items, gallery.index, opener);
      } else {
        saveBlobAs(blob, filename);
      }
    } catch (error) {
      setProblem(messageOf(error));
    }
  };

  const name = attachmentFilename(href, "file");
  return (
    <a
      href={href}
      data-file-card={card || undefined}
      title={problem ?? (card ? name : undefined)}
      className={problem === undefined ? undefined : "text-red-700 dark:text-red-400"}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        if (isDownloadClick(event)) {
          void save();
        } else {
          void openOrSave(event.currentTarget);
        }
      }}
      onAuxClick={(event) => {
        if (event.button === 1) {
          event.preventDefault();
          event.stopPropagation();
          void save();
        }
      }}
    >
      {card ? (
        <>
          <Icon name="docs" className="mx-1 size-6 text-ink-500" />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-semibold">{children || name}</span>
            <span className="block truncate text-xs text-ink-500 dark:text-ink-400">
              {problem ?? (typeof children === "string" && children !== name ? name : attachmentType(name))}
            </span>
          </span>
          <Icon name="download" className="size-4 text-ink-500" />
        </>
      ) : children}
    </a>
  );
}

/**
 * An attached image, shown in place. Images go in an `<img>`, where an SVG's
 * scripts do not run. A plain click opens the preview dialog; Cmd/Ctrl-click
 * and middle-click save the file directly.
 */
export function AttachmentImage({
  src,
  alt,
  node,
}: {
  readonly src: string;
  readonly alt: string | undefined;
  readonly node?: object | undefined;
}) {
  const { api } = useSession();
  const queries = useQueryClient();
  const preview = useImagePreview();
  const scope = useContext(MarkdownAttachmentContext);
  // Native lazy loading only sees the blob URL. Defer the authenticated download itself.
  const button = useRef<HTMLButtonElement>(null);
  const [nearby, setNearby] = useState(false);
  useEffect(() => {
    const element = button.current;
    const root = element?.closest("[data-message-scroller]");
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
  }, []);
  const { url, error } = useAttachmentObjectUrl(src, nearby, true);
  const [saveProblem, setSaveProblem] = useState<string>();

  const sizes = useContext(ImageSizesContext);
  const cached = queries.getQueryData<Blob>(attachmentQueryKey(src, true));
  const dimensions = sizes?.[attachmentIdOf(src) ?? ""] ?? (cached && measuredSizes.get(cached));
  const rawAlt = alt?.trim() ?? "";
  const filename = attachmentFilename(src, rawAlt === "" ? "image" : rawAlt);
  const label = rawAlt === "" ? filename : rawAlt;

  const save = async (): Promise<void> => {
    try {
      await fetchAndSaveAttachment(api, queries, src, filename);
      setSaveProblem(undefined);
    } catch (failure) {
      setSaveProblem(messageOf(failure));
    }
  };

  const problem = saveProblem ?? (error !== null ? messageOf(error) : undefined);
  const reserved = problem === undefined ? dimensions : undefined;

  return (
    <button
      type="button"
      ref={button}
      data-sized-image={reserved && ""}
      style={reserved && {
        width: `min(${reserved.width}px, var(--image-height, 20rem) * ${reserved.width / reserved.height})`,
        aspectRatio: `${reserved.width} / ${reserved.height}`,
      }}
      title={problem ?? `Preview ${filename}`}
      onClick={(event) => {
        event.stopPropagation();
        if (isDownloadClick(event) || preview === undefined) {
          void save();
          return;
        }
        const fallback = { path: src, filename, alt: label };
        const gallery =
          scope?.resolveGallery(node, fallback, (path) => cachedAttachmentMime(queries, path)) ?? {
            items: [fallback],
            index: 0,
          };
        preview.open(gallery.items, gallery.index, event.currentTarget);
      }}
      onAuxClick={(event) => {
        if (event.button === 1) {
          event.preventDefault();
          event.stopPropagation();
          void save();
        }
      }}
      className="my-1 inline-block max-w-full cursor-zoom-in rounded text-left align-middle"
    >
      {url === undefined ? (
        <span className={reserved ? "sr-only" : problem === undefined ? "break-words text-ink-500" : "break-words text-red-700 dark:text-red-400"}>{label}</span>
      ) : (
        <img
          src={url}
          alt={label}
          loading="lazy"
          onLoad={({ currentTarget }) => {
            if (cached && !dimensions && currentTarget.naturalWidth && currentTarget.naturalHeight) {
              measuredSizes.set(cached, { width: currentTarget.naturalWidth, height: currentTarget.naturalHeight });
            }
          }}
          className="block max-h-80 max-w-full rounded border border-ink-200 dark:border-ink-800"
        />
      )}
    </button>
  );
}
