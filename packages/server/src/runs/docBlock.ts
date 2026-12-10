/**
 * How a Doc stands, as the text an agent's runtime is given when a Run starts
 * in the Doc's conversation. Read from the Doc each time, as `taskBlock.ts`
 * reads a Task.
 *
 * Facts only, and not the Doc's text: `pier doc show` prints that. The title is
 * written by other parties, so it is quoted with a gutter.
 */

import { eq } from "drizzle-orm";

import type { DbPool } from "../db/client.ts";
import { docs } from "../db/schema.ts";
import { findDocs } from "../docs/docView.ts";
import { quoted } from "./taskBlock.ts";

/** The block for the Doc whose conversation this is, or undefined when the agent cannot see such a Doc. */
export async function composeDocBlock(db: DbPool, agent: { readonly id: string }, conversationId: string): Promise<string | undefined> {
  const [doc] = await findDocs(db, agent.id, eq(docs.conversationId, conversationId), 1);
  if (doc === undefined) return undefined;

  const attributes = [`ref="${doc.ref}"`, `version="${doc.version}"`, `status="${doc.status}"`, `open_comments="${doc.open_comments}"`];
  return `<pier-doc ${attributes.join(" ")}>\nTitle:\n${quoted(doc.title)}\n</pier-doc>`;
}
