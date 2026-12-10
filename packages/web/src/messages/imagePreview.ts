/**
 * Attachment images and links in Markdown: which links point to files on this
 * server, which MIME types can be shown in an `<img>` inside the preview dialog,
 * how one Markdown block groups its images for `← / →` stepping, and the pan and
 * zoom arithmetic of the preview stage.
 *
 * Uploaded files are never opened as a document of their own: thumbnails and
 * the preview dialog both render authenticated `blob:` URLs inside `<img>`,
 * where SVG scripts, external fetches and internal links are disabled by the
 * browser, and modifier or middle clicks save the file instead.
 */

import { attachmentIdOf, ATTACHMENTS_PATH } from "@pier/shared/protocol";

/** Browser-renderable image types that are safe inside `<img>`. */
const PREVIEWABLE_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/gif",
  "image/webp",
  "image/avif",
  "image/apng",
  "image/svg+xml",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
]);

/** Pointer movement in CSS pixels beyond which a press counts as a pan drag rather than a click. */
export const DRAG_THRESHOLD_PX = 5;

/** True for a link to an attachment on this server: only those are fetched with the session's credentials. */
export const isAttachmentPath = (href: string | undefined): href is string =>
  href !== undefined && href.startsWith(`${ATTACHMENTS_PATH}/`) && attachmentIdOf(href) !== undefined;

/** True when a fetched attachment's `Content-Type` can be shown in the image preview dialog. */
export function isPreviewableImageMime(mime: string | undefined): boolean {
  const normalized = (mime ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return PREVIEWABLE_IMAGE_MIMES.has(normalized);
}

/**
 * Extracts the file name from `/api/attachments/<id>/<name>`, falling back to
 * `fallback` when the path carries only the attachment id or an empty segment.
 */
export function attachmentFilename(path: string, fallback = "file"): string {
  const cleanPath = path.trim().split(/[?#]/)[0] ?? "";
  const match = /^\/api\/attachments\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/(.+)$/i.exec(cleanPath);
  const raw = match?.[1];
  if (raw === undefined || raw === "") return fallback;
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded === "" ? fallback : decoded;
  } catch {
    return raw;
  }
}

/**
 * True when a pointer click asks to download the file directly rather than open
 * the preview: Cmd/Ctrl-click or middle-click. Uploaded bytes are never opened
 * in a new tab as a standalone document.
 */
export function isDownloadClick(event: {
  readonly button: number;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
}): boolean {
  if (event.button === 1) return true;
  return event.button === 0 && (event.metaKey || event.ctrlKey);
}

/** One image shown in the preview dialog. */
export interface PreviewImage {
  readonly path: string;
  readonly filename: string;
  readonly alt: string;
}

/** One attachment occurrence inside a rendered Markdown tree. */
export interface AttachmentEntry extends PreviewImage {
  readonly occurrence: number;
  readonly kind: "img" | "link";
}

/** The part of a HAST tree needed to index attachment images and links in reading order. */
export interface HastNode {
  readonly type: string;
  readonly tagName?: string | undefined;
  readonly value?: string | undefined;
  readonly properties?: {
    readonly src?: unknown;
    readonly alt?: unknown;
    readonly href?: unknown;
  } | undefined;
  readonly children?: readonly HastNode[] | undefined;
}

function textContentOf(node: HastNode): string {
  if (node.type === "text") return node.value ?? "";
  return (node.children ?? []).map(textContentOf).join("");
}

function containsAttachmentImage(node: HastNode): boolean {
  for (const child of node.children ?? []) {
    if (child.type === "element" && child.tagName === "img" && typeof child.properties?.src === "string" && isAttachmentPath(child.properties.src)) {
      return true;
    }
    if (containsAttachmentImage(child)) return true;
  }
  return false;
}

/**
 * Collects every attachment image and attachment link in a sanitized HAST tree
 * in reading order, recording which HAST element corresponds to each entry.
 */
export function collectAttachmentsFromTree(root: HastNode): {
  readonly entries: readonly AttachmentEntry[];
  readonly byNode: WeakMap<object, number>;
} {
  const entries: AttachmentEntry[] = [];
  const byNode = new WeakMap<object, number>();

  const walk = (node: HastNode): void => {
    if (node.type === "element") {
      if (node.tagName === "img") {
        const src = typeof node.properties?.src === "string" ? node.properties.src : undefined;
        if (isAttachmentPath(src)) {
          const rawAlt = typeof node.properties?.alt === "string" ? node.properties.alt.trim() : "";
          const filename = attachmentFilename(src, rawAlt === "" ? "image" : rawAlt);
          const alt = rawAlt === "" ? filename : rawAlt;
          const occurrence = entries.length;
          entries.push({ occurrence, kind: "img", path: src, filename, alt });
          byNode.set(node, occurrence);
          return;
        }
      }
      // A link that wraps an attachment image (`[![alt](att)](att)`) is represented by the image inside it.
      if (node.tagName === "a") {
        const href = typeof node.properties?.href === "string" ? node.properties.href : undefined;
        if (isAttachmentPath(href) && !containsAttachmentImage(node)) {
          const text = textContentOf(node).trim();
          const filename = attachmentFilename(href, text === "" ? "file" : text);
          const alt = text === "" ? filename : text;
          const occurrence = entries.length;
          entries.push({ occurrence, kind: "link", path: href, filename, alt });
          byNode.set(node, occurrence);
        }
      }
    }
    for (const child of node.children ?? []) walk(child);
  };

  walk(root);
  return { entries, byNode };
}

/**
 * Builds the ordered gallery for one Markdown block when `openedOccurrence` is
 * clicked. Every Markdown image (`![...]`) in the block belongs to the gallery;
 * plain attachment links (`[...]`) join it only when already known to be
 * previewable images (including the link that was just clicked).
 */
export function galleryFor(
  entries: readonly AttachmentEntry[],
  openedOccurrence: number,
  mimeOf: (path: string) => string | undefined,
): { readonly items: readonly PreviewImage[]; readonly index: number } | undefined {
  const included = entries.filter(
    (entry) => entry.kind === "img" || entry.occurrence === openedOccurrence || isPreviewableImageMime(mimeOf(entry.path)),
  );
  const index = included.findIndex((entry) => entry.occurrence === openedOccurrence);
  if (index === -1) return undefined;
  return {
    items: included.map(({ path, filename, alt }) => ({ path, filename, alt })),
    index,
  };
}

/** Per-`<Markdown>` scope that connects a rehype pass to the rendered attachment components. */
export interface MarkdownAttachmentScope {
  readonly plugin: () => (tree: HastNode) => void;
  resolveGallery(
    node: object | undefined,
    fallback: PreviewImage,
    mimeOf: (path: string) => string | undefined,
  ): { readonly items: readonly PreviewImage[]; readonly index: number };
}

/** Creates an attachment gallery scope for a single `<Markdown>` block. */
export function createAttachmentScope(): MarkdownAttachmentScope {
  let latest: { entries: readonly AttachmentEntry[]; byNode: WeakMap<object, number> } = {
    entries: [],
    byNode: new WeakMap(),
  };
  return {
    plugin: () => (tree: HastNode) => {
      latest = collectAttachmentsFromTree(tree);
    },
    resolveGallery(node, fallback, mimeOf) {
      const occurrence = node === undefined ? undefined : latest.byNode.get(node);
      if (occurrence !== undefined) {
        const resolved = galleryFor(latest.entries, occurrence, mimeOf);
        if (resolved !== undefined) return resolved;
      }
      return { items: [fallback], index: 0 };
    },
  };
}

/** Clamps a previous/next step within `[0, total - 1]`. */
export function stepPreviewIndex(index: number, total: number, delta: -1 | 1): number {
  if (total <= 1) return 0;
  return Math.min(total - 1, Math.max(0, index + delta));
}

/** True once pointer travel exceeds `DRAG_THRESHOLD_PX`. */
export function exceededDragThreshold(dx: number, dy: number): boolean {
  return Math.hypot(dx, dy) >= DRAG_THRESHOLD_PX;
}

/**
 * Scroll offsets that place `(focusX, focusY)` (each in `[0, 1]`) of the
 * full-size image near the center of the scrollable preview stage.
 */
export function zoomScrollTarget(box: {
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly imageLeft: number;
  readonly imageTop: number;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly focusX: number;
  readonly focusY: number;
}): { readonly left: number; readonly top: number } {
  const clampedX = Math.min(1, Math.max(0, box.focusX));
  const clampedY = Math.min(1, Math.max(0, box.focusY));
  return {
    left: Math.max(0, Math.round(box.imageLeft + clampedX * box.imageWidth - box.stageWidth / 2)),
    top: Math.max(0, Math.round(box.imageTop + clampedY * box.imageHeight - box.stageHeight / 2)),
  };
}
