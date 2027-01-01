/**
 * The pictures an executor made (T-2660): its daemon sends them one by one before the report
 * (`PUT /api/runner/execs/<panel run>/made/<1 to 4>?name=<file name>`), and the report then ends with them.
 *
 * Each becomes a file of the conversation the call was made in, attached by the agent that called, so that those who see the
 * report see it, and it is deleted with that conversation. Its id is made of the run's and its place among them. So one sent
 * again, as after the daemon restarted, is the same one, and nothing else has to be kept of which run made which.
 */

import { createHash } from "node:crypto";
import { rm } from "node:fs/promises";

import { and, eq, inArray } from "drizzle-orm";

import { attachmentPath, EXEC_LIMITS, madePictureMime, type ExecOriginDto, type MissingPictureDto } from "@pier/shared/protocol";

import { cleanFilename, headOf, markdownFor, receiveBytes, storeReceived, type AttachmentFiles } from "../attachments/attachments.ts";
import { pictureSize, wantsPreview } from "../attachments/preview.ts";
import type { DbPool, DbTx } from "../db/client.ts";
import { attachments, conversations, panelRuns, panels } from "../db/schema.ts";
import { sqlStateOf } from "../db/sqlState.ts";
import { InvalidRequestError, TryAgainError } from "../errors.ts";
import { isUuid } from "../ids.ts";
import { lockUnlessArchived } from "../wakes/wakes.ts";

/** The id of the picture a run hands over at a place, from 1. */
export function madePictureId(panelRunId: string, place: number): string {
  const hex = createHash("sha256").update(`${panelRunId.toLowerCase()}/${String(place)}`).digest("hex");
  // A UUID of the kind whose makers choose the bits (version 8).
  return [hex.slice(0, 8), hex.slice(8, 12), `8${hex.slice(13, 16)}`, `8${hex.slice(17, 20)}`, hex.slice(20, 32)].join("-");
}

const placesOf = (panelRunId: string): string[] => Array.from({ length: EXEC_LIMITS.madePictures }, (_, at) => madePictureId(panelRunId, at + 1));

/** What a report ends with: the pictures its run handed over, in their order; empty when there are none. */
export async function madePictures(tx: DbTx, panelRunId: string): Promise<string> {
  const ids = placesOf(panelRunId);
  const rows = await tx.select({ id: attachments.id, filename: attachments.filename, mime: attachments.mime }).from(attachments).where(inArray(attachments.id, ids));
  return rows
    .toSorted((a, b) => ids.indexOf(a.id) - ids.indexOf(b.id))
    .map(({ id, filename, mime }) => markdownFor(filename, mime, attachmentPath(id, filename)))
    .join("\n\n");
}

/** What it says of those that are missing; empty when none is. Of one whose answer its computer did not get, only what is here tells whether it arrived. */
export async function missingPictures(tx: DbTx, panelRunId: string, missing: readonly MissingPictureDto[] = []): Promise<string> {
  const sent = missing.flatMap(({ place }) => (place === undefined ? [] : [madePictureId(panelRunId, place)]));
  const here = new Set(sent.length === 0 ? [] : (await tx.select({ id: attachments.id }).from(attachments).where(inArray(attachments.id, sent))).map(({ id }) => id));
  const left = missing.filter(({ place }) => place === undefined || !here.has(madePictureId(panelRunId, place)));
  const named = left.flatMap(({ name, why }) => (name === undefined ? [] : [`${name}: ${why}`]));
  return [
    ...(named.length === 0 ? [] : [`Not handed over from \`pictures/\`: ${named.join("; ")}.`]),
    ...left.flatMap(({ name, why }) => (name === undefined ? [`What it may have left in \`pictures/\` was not handed over: ${why}.`] : [])),
  ].join("\n\n");
}

/**
 * What each of these attachments was made from, of those that an executor handed over: all that its call was given, as it is of
 * its report (origins.ts). Whoever may not have the one may not have the other, however it is named. A picture may outlive its
 * call, as when the thread it was made in is deleted (conversations/threadDelete.ts): then nobody can tell, and it is of no Home.
 */
export async function madeFrom(tx: DbTx, given: readonly { readonly id: string; readonly conversationId: string }[]): Promise<ReadonlyMap<string, readonly ExecOriginDto[]>> {
  const made = given.filter(({ id }) => id[14] === "8");
  if (made.length === 0) return new Map();
  const ran = await tx
    .select({ id: panelRuns.id, subject: panels.subject })
    .from(panelRuns)
    .innerJoin(panels, eq(panels.id, panelRuns.panelId))
    .where(and(eq(panels.kind, "exec"), inArray(panels.conversationId, [...new Set(made.map(({ conversationId }) => conversationId))])));
  const known = new Map(ran.flatMap(({ id, subject }) => (subject.kind === "exec" ? placesOf(id).map((place) => [place, subject.origins] as const) : [])));
  return new Map(made.map(({ id }) => [id, known.get(id) ?? [{ home: null }]]));
}

export interface MadePictureUpload {
  readonly runnerId: string;
  readonly panelRunId: string;
  readonly place: number;
  readonly name: string | undefined;
  readonly body: ReadableStream<Uint8Array> | null;
}

/** The run, while it is at work on that computer, and where its call was made. */
function atWork(tx: DbTx, { runnerId, panelRunId }: Pick<MadePictureUpload, "runnerId" | "panelRunId">) {
  return tx
    .select({ id: panelRuns.id, caller: panels.requestedBy, conversationId: conversations.id, kind: conversations.kind, under: conversations.parentConversationId })
    .from(panelRuns)
    .innerJoin(panels, eq(panels.id, panelRuns.panelId))
    .innerJoin(conversations, eq(conversations.id, panels.conversationId))
    .where(and(eq(panelRuns.id, panelRunId.toLowerCase()), eq(panelRuns.runnerId, runnerId), eq(panelRuns.status, "running"), eq(panels.kind, "exec"), eq(panels.status, "running")));
}

/** Keeps one. False when no such run is at work on that computer; refuses what is no picture, or too large. */
export async function keepMadePicture(db: DbPool, files: AttachmentFiles, upload: MadePictureUpload): Promise<boolean> {
  if (!isUuid(upload.panelRunId) || !Number.isInteger(upload.place) || upload.place < 1 || upload.place > EXEC_LIMITS.madePictures) return false;
  // Before a byte is kept.
  const [before] = await db.transaction((tx) => atWork(tx, upload));
  if (before === undefined) return false;
  const lockIds = before.kind === "thread" && before.under !== null ? [before.conversationId, before.under] : [before.conversationId];
  const received = await receiveBytes(files.store.incoming, upload.body, EXEC_LIMITS.pictureBytes);
  try {
    // By what is in it, not by what the daemon or its name says.
    const mime = madePictureMime(await headOf(received.temporary));
    if (mime === undefined) throw new InvalidRequestError("An executor hands over PNG, JPEG and WebP pictures only.");
    const size = await pictureSize(received.temporary, mime);
    const kept = await storeReceived(db, files, received, async (tx) => {
      // The conversations first, as deleting a thread takes them, and then its calls. The run is held until this one is kept, so
      // that its answer, which ends with the pictures that are here, comes before or after; never waited for, as whoever has it
      // may wait for the conversation: then the daemon tries again.
      const [run] = (await lockUnlessArchived(tx, lockIds)) ? await atWork(tx, upload).for("share", { of: panelRuns, noWait: true }) : [];
      if (run === undefined) return "refused";
      const id = madePictureId(run.id, upload.place);
      const [added] = await tx
        .insert(attachments)
        .values({
          id,
          conversationId: run.conversationId,
          filename: cleanFilename(upload.name),
          mime,
          sizeBytes: received.size,
          storageKey: received.key,
          createdBy: run.caller,
          ...(size === undefined ? {} : size),
        })
        // Sent again, as after its daemon started anew: the first one stays.
        .onConflictDoNothing({ target: attachments.id })
        .returning({ id: attachments.id });
      if (added !== undefined) return "added";
      const [there] = await tx.select({ key: attachments.storageKey }).from(attachments).where(eq(attachments.id, id));
      return there?.key === received.key ? "there" : "taken";
    }).catch((error: unknown) => {
      throw sqlStateOf(error) === "55P03" ? new TryAgainError("Something else is changing this executor. Try again.") : error;
    });
    if (kept !== "added") await files.removeUnused([received.key]);
    else if (wantsPreview(mime, received.size)) void files.ensurePreview(received.key);
    if (kept === "taken") throw new InvalidRequestError("Another picture was handed over in that place.");
    return kept !== "refused";
  } finally {
    await rm(received.temporary, { force: true });
  }
}
