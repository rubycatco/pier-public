/**
 * The times in `<pierHome>/daemon.log`: every line begins with when it was written, in UTC to the millisecond.
 *
 * The daemon and the process of each Run write to that one file, most of it with `console`. Each puts the time in as
 * its output leaves the process, so nothing that logs has to know, and output that goes anywhere else, such as a
 * terminal or a supervisor's own journal, stays as it is.
 */

import { fstatSync, statSync } from "node:fs";
import { join } from "node:path";

/** `text`, whole lines as `console` writes them, with `at` before each: a stack trace has its time on every line. */
export function timed(text: string, at: Date): string {
  if (text === "") return text;
  const time = `${at.toISOString()} `;
  return time + text.replace(/\n(?!$)/g, `\n${time}`);
}

/** Whether what `stream` writes goes to the file `path`. */
function goesTo(stream: { readonly fd?: number }, path: string): boolean {
  try {
    const [open, file] = [fstatSync(stream.fd ?? -1), statSync(path)];
    return open.dev === file.dev && open.ino === file.ino;
  } catch {
    return false;
  }
}

/** Puts the time before each line this process writes to the daemon's log in `pierHome`, if its output goes there. */
export function timeLogLines(pierHome: string): void {
  const streams = [process.stdout, process.stderr].filter((stream) => goesTo(stream, join(pierHome, "daemon.log")));
  for (const stream of streams) {
    const write = stream.write.bind(stream) as (chunk: unknown, ...rest: unknown[]) => boolean;
    // One write stays one write, so that processes appending at once do not break into each other's lines. Bytes are a
    // runtime's own stderr, which its library passes on in pieces when asked to (`OAR_CHILD_STDERR`): no whole lines.
    stream.write = ((chunk: unknown, ...rest: unknown[]) => write(typeof chunk === "string" ? timed(chunk, new Date()) : chunk, ...rest)) as typeof stream.write;
  }
  // Node prints the error that ends a process itself, past `process.stderr`: this line before it has the time.
  if (streams.includes(process.stderr)) {
    process.on("uncaughtExceptionMonitor", (_error, origin) => console.error(`Process ${process.pid} ends on an error nothing caught (${origin}):`));
  }
}
