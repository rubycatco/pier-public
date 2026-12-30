/** Text a command takes from standard input: when none is given, or when what is given is `-` alone. */

import { UsageError } from "./api.ts";

/** Everything on standard input, without the newlines a here-document or `echo` ends with. */
export async function standardInput(what: string): Promise<string> {
  if (process.stdin.isTTY) throw new UsageError(`Give ${what} on standard input, such as from a file: < text.md.`);
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").replace(/\n+$/, "");
}

/**
 * The text given to a command, or what is on standard input when it is `-` alone, as `--file -` and `--brief -` have it.
 * Taken as it is, the reader would get a lone dash and none of what was written (T-2453). `-` with nothing on standard
 * input is refused, also where the command can do without the text: whoever wrote `-` had something to say.
 */
export async function textGiven<T extends string | undefined>(text: T, what: string): Promise<T | string> {
  if (text?.trim() !== "-") return text;
  const read = await standardInput(what);
  if (read.trim() === "") throw new UsageError(`- takes ${what} from standard input, and there is nothing on it. Nothing was done.`);
  return read;
}
