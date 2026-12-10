import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext, useRef, useState, type ReactNode } from "react";

import { MAX_ATTACHMENT_BYTES } from "@pier/shared/protocol";

import {
  attachmentFilename,
  isAttachmentPath,
  isDownloadClick,
  isPreviewableImageMime,
  type MarkdownAttachmentScope,
} from "../messages/imagePreview.ts";
import { Icon, ICON_BUTTON } from "./bits.tsx";
import {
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
  children,
  node,
}: {
  readonly href: string;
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

  return (
    <a
      href={href}
      title={problem ?? undefined}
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
      {children}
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
  const { url, error } = useAttachmentObjectUrl(src, true);
  const [saveProblem, setSaveProblem] = useState<string>();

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

  return (
    <button
      type="button"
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
        <span className={`break-words ${problem === undefined ? "text-ink-500" : "text-red-700 dark:text-red-400"}`}>{label}</span>
      ) : (
        <img
          src={url}
          alt={label}
          loading="lazy"
          className="block max-h-80 max-w-full rounded border border-ink-200 dark:border-ink-800"
        />
      )}
    </button>
  );
}
