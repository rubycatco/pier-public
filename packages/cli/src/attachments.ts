import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { parseArgs } from "node:util";

import { attachmentIdOf, ATTACHMENTS_PATH, MAX_ATTACHMENT_BYTES, type AttachmentResponse } from "@pier/shared/protocol";

import { UsageError, type Client } from "./api.ts";
import { atMost } from "./arguments.ts";

interface AttachmentContext {
  readonly client: Client;
  readonly show: <T>(response: T, asText: (response: T) => string) => void;
}

/** Types by extension, for the files agents and people attach most; anything else is sent as bytes of no known type. */
const TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".log": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".html": "text/html",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

export const sizeOf = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

async function standardInputBytes(): Promise<Buffer> {
  if (process.stdin.isTTY) throw new UsageError("Give a file, or - with the file on standard input.");
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** `pier attach <target> <file>`: uploads the file to the conversation and prints the Markdown that links it. */
export async function attach({ client, show }: AttachmentContext, args: string[], target: string): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { name: { type: "string" }, type: { type: "string" } },
  });
  const file = positionals[1];
  atMost(2, positionals, "Attach one file at a time: pier attach <target> <file>.");
  if (file === undefined) throw new UsageError("Say which file to attach: pier attach <target> <file>.");
  if (file === "-" && values.name === undefined) throw new UsageError("A file from standard input needs a --name.");
  const name = values.name ?? basename(file);
  const bytes = file === "-" ? await standardInputBytes() : readFileSync(file);
  if (bytes.length > MAX_ATTACHMENT_BYTES) throw new UsageError(`${name} is ${sizeOf(bytes.length)}; an attachment is at most ${sizeOf(MAX_ATTACHMENT_BYTES)}.`);

  const query = new URLSearchParams({ to: target, name });
  const type = values.type ?? TYPES[extname(name).toLowerCase()] ?? "application/octet-stream";
  show(await client.upload<AttachmentResponse>(`${ATTACHMENTS_PATH}?${query}`, bytes, type), ({ attachment }) =>
    [
      `Attached ${attachment.filename} (${sizeOf(attachment.size_bytes)}) to ${target}. Put this in a message or a Doc to link it:`,
      "",
      attachment.markdown,
    ].join("\n"),
  );
  return 0;
}

/** `pier download <link or id>`: saves an attachment, by default under its own name in the current directory. */
export async function download({ client }: AttachmentContext, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { out: { type: "string", short: "o" }, force: { type: "boolean", default: false } },
  });
  atMost(1, positionals, "Download one attachment at a time: pier download <link>.");
  const id = attachmentIdOf(positionals[0] ?? "");
  if (id === undefined) throw new UsageError("Name an attachment by its link, /api/attachments/<id>/<name>, or its id.");

  const { bytes, filename } = await client.download(`${ATTACHMENTS_PATH}/${id}`);
  if (values.out === "-") {
    process.stdout.write(bytes);
    return 0;
  }
  // The server's name has no directories in it; basename keeps it that way.
  const path = values.out ?? join(".", basename(filename ?? id));
  if (existsSync(path) && !values.force) throw new UsageError(`${path} exists. Choose another with --out, or replace it with --force.`);
  writeFileSync(path, bytes);
  process.stdout.write(`Saved ${path} (${sizeOf(bytes.length)}).\n`);
  return 0;
}
