/** Every change to a Doc starts here: under the Doc's row lock, with its latest version. */

import { and, eq } from "drizzle-orm";

import type { DocStatus } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { docs, docVersions, type BlockBlame } from "../db/schema.ts";
import { holdRunLive, wakeDepthOf } from "../runs/liveRun.ts";
import { blameBlocks, splitBlocks } from "./blocks.ts";
import type { SpeakingRun } from "./docChanges.ts";
import { getDoc } from "./docView.ts";

/** A Doc held under its row lock, with its latest version. */
export interface LockedDoc {
  readonly id: string;
  readonly ref: string;
  readonly conversationId: string;
  readonly title: string;
  readonly status: DocStatus;
  readonly settledVersion: number | null;
  readonly version: number;
  readonly content: string;
  readonly blame: readonly BlockBlame[];
  readonly wakeDepth: number;
  /** The live Run that is at it; none for a person, or an agent's own token. */
  readonly run: SpeakingRun | undefined;
}

/** The Doc a change was made to, as browsers are told of it, naming it to those who may see it (`WebHub.docChanged`). */
export type ChangedDoc = Pick<LockedDoc, "ref" | "conversationId">;

/** Only what `ChangedDoc` holds of `doc`, so a result does not carry the Doc's text along. */
export const changedDoc = (doc: ChangedDoc): ChangedDoc => ({ ref: doc.ref, conversationId: doc.conversationId });

/** Checks the writer may see the Doc and its Run is live, then locks the Doc until commit. */
export async function lockDoc(tx: DbTx, writer: Actor, reference: string): Promise<LockedDoc> {
  const run = writer.run === undefined ? undefined : await holdRunLive(tx, writer.run.id);
  const visible = await getDoc(tx, writer.id, reference);
  const [doc] = await tx
    .select({
      conversationId: docs.conversationId,
      title: docs.title,
      status: docs.status,
      settledVersion: docs.settledVersion,
      version: docs.currentVersion,
    })
    .from(docs)
    .where(eq(docs.id, visible.id))
    .for("update");
  if (doc === undefined) throw new Error(`${visible.ref} vanished while it was being changed`);
  const [current] = await tx
    .select({ content: docVersions.content, blame: docVersions.blockBlame, authorId: docVersions.authorId })
    .from(docVersions)
    .where(and(eq(docVersions.docId, visible.id), eq(docVersions.version, doc.version)));
  if (current === undefined) throw new Error(`${visible.ref} has no version ${doc.version}`);
  // Aligned with the blocks as this parser cuts them, as reading does.
  const blame = blameBlocks(splitBlocks(current.content), current.blame, { authorId: current.authorId, version: doc.version });
  return {
    id: visible.id,
    ref: visible.ref,
    ...doc,
    content: current.content,
    blame,
    wakeDepth: wakeDepthOf(writer, run),
    run: writer.run === undefined || run === undefined ? undefined : { ...run, id: writer.run.id },
  };
}
