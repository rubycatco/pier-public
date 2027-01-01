/**
 * Attachments: files kept by the server and linked from Markdown wherever they
 * are used, in a message, a Doc or a Task (docs/DESIGN.md §2, §3).
 *
 * An attachment belongs to the conversation it was uploaded to and is seen by
 * whoever sees that conversation. It never changes once uploaded. Markdown
 * links to it by its path, `/api/attachments/<id>/<file name>`; the name is
 * there for people reading the link and is not checked.
 */

/** Bytes in one attachment. */
export const MAX_ATTACHMENT_BYTES = 25 * 1024 * 1024;
export const MAX_ATTACHMENT_NAME_LENGTH = 200;

/** `POST /api/attachments?to=<target>&name=<file name>`; the body is the file, its type in `Content-Type`. */
export const ATTACHMENTS_PATH = "/api/attachments";

export const attachmentPath = (id: string, filename: string): string => `${ATTACHMENTS_PATH}/${id}/${encodeURIComponent(filename)}`;

/**
 * Where to fetch a picture to show it in place: a smaller copy for a large photo or screenshot, made by the server
 * the first time it is asked for, and the file itself for anything else. Downloads use the attachment's own path.
 */
export const attachmentPreviewPath = (path: string): string => `${path.split(/[?#]/)[0] ?? path}?preview=1`;

/**
 * The id of the attachment a link points at: its path, alone or after any origin, or the id itself. The file name is one
 * part of the path, as the server serves it. One that a browser would read as a step to another path (`..`, `%2e%2e`,
 * a backslash) names no attachment: a page asks for these paths with the reader's session.
 */
export function attachmentIdOf(text: string): string | undefined {
  const match = /^(?:[a-z][a-z0-9+.-]*:\/\/[^/]+)?(?:\/api\/attachments\/)?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\/(?!(?:\.|%2e){1,2}$)[^/\\?#\p{Cc}]*)?$/iu.exec(
    text.trim(),
  );
  return match?.[1]?.toLowerCase();
}

export interface AttachmentDto {
  readonly id: string;
  readonly filename: string;
  readonly mime: string;
  readonly size_bytes: number;
  readonly conversation_id: string;
  readonly created_by: string;
  readonly created_at: string;
  /** Its path on the server, `/api/attachments/<id>/<file name>`. */
  readonly path: string;
  /** What to paste into Markdown: an image for an image, otherwise a link. */
  readonly markdown: string;
}

export interface AttachmentResponse {
  readonly attachment: AttachmentDto;
}
