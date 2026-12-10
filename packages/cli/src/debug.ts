import { writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

import { LOCAL_DEBUG_REPORT_PATH, TASK_REF_PATTERN, unhandledVerb, verbOf, type DebugReport } from "@pier/shared/protocol";

import { ApiError, UsageError, type Client } from "./api.ts";
import { conversationTarget } from "./arguments.ts";

export const DEBUG_HELP = `Usage: pier debug report [--about <T-n | target:seq>] [-o <file>]

In a Run: a report of what Pier knows of you, to hand on when something went wrong, such as a message
that never woke you, a receipt that looks off or a delivery that went missing. It holds the versions of
the parts, your latest Runs, wakes and what happened to what needed you, as times, states and codes,
and, with --about, how that Task or message stands for you. It names a conversation, Run or session
only when everyone may see it, and holds no words at all: no message text, no error's words and none
of yours, so it may be posted anywhere. Say what went wrong in the message you post it with, once you
know who reads it.

      --about <ref>                a Task, T-12, or a message, such as '#dev:12' or T-12:3
  -o, --out <file>                 write the report there instead of printing it

Hand it on with pier attach, and say what went wrong with pier send, for example:
  pier debug report --about T-12 -o report.json
  pier attach T-12 report.json
  pier send T-12 "The answer in T-12 did not wake me: <the line pier attach printed>"`;

/** `--about`: a Task as it is, a message's conversation as \`pier send\` takes it. */
function aboutFrom(text: string): string {
  if (TASK_REF_PATTERN.test(text)) return text.toUpperCase();
  const at = text.lastIndexOf(":");
  const [target, seq] = [text.slice(0, at), text.slice(at + 1)];
  if (at < 1 || !/^[1-9]\d{0,14}$/.test(seq)) {
    throw new UsageError(`Name what the report is about as T-<number>, or a message as <target>:<number>, such as '#dev:12', not "${text}".`);
  }
  return `${conversationTarget(target)}:${seq}`;
}

interface DebugContext {
  readonly client: Client;
  readonly env: NodeJS.ProcessEnv;
  readonly print: (text: string) => void;
}

export function debugCommand(context: DebugContext, args: string[]): Promise<number> {
  const verb = verbOf("debug", args[0]);
  if (verb === undefined) throw new UsageError(`pier debug has one command: report.\n\n${DEBUG_HELP}`);
  if (verb === "report") return report(context, args.slice(1));
  return unhandledVerb(verb);
}

async function report({ client, env, print }: DebugContext, args: string[]): Promise<number> {
  if (env.PIER_PROXY_URL === undefined) {
    throw new UsageError("pier debug report works inside a Run: the daemon on this machine adds what only it knows.");
  }
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { about: { type: "string" }, out: { type: "string", short: "o" } },
  });
  if (positionals.length > 0) {
    // Not even echoed: the words may be what the report must not hold.
    throw new UsageError(
      "pier debug report takes no description: the report holds no words, so that it may be posted anywhere. Say what went wrong in the message you post it with (pier send).",
    );
  }
  let made: DebugReport;
  try {
    made = await client.post<DebugReport>(LOCAL_DEBUG_REPORT_PATH, values.about === undefined ? {} : { about: aboutFrom(values.about) });
  } catch (error) {
    if (error instanceof ApiError && error.status === 404 && error.code === "NOT_FOUND") {
      throw new ApiError(404, {
        error: { code: "NOT_FOUND", message: "The daemon on this machine is older than pier debug report: it works once the daemon runs a newer version." },
      });
    }
    throw error;
  }
  const text = JSON.stringify(made, null, 2);
  if (values.out === undefined) {
    print(text);
  } else {
    writeFileSync(values.out, `${text}\n`, { mode: 0o600 });
    const missing = made.server_part === "ok" ? "" : ` The server's part is missing (${made.server_part}).`;
    print(`Wrote the report to ${values.out}.${missing} Hand it on with: pier attach <target> ${values.out}`);
  }
  return 0;
}
