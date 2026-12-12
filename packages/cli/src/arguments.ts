/** What several commands take alike: conversations named in their arguments, and no more arguments than they use. */

import { DOC_REF_PATTERN, parseRef, TASK_REF_PATTERN, UUID_PATTERN } from "@pier/shared/protocol";

import { UsageError } from "./api.ts";

/**
 * A conversation as the server names it: `#general`, `#general:12`, `@handle`, `@handle:12`,
 * `T-4`, `D-12`, a conversation id and `<conversation id>:12` as they are, and a bare name as the
 * channel it names, so `general` is `#general`. A message's reference (`T-4:5`, `#general:12:3`,
 * `dm:alice+bob:7`, `<conversation id>:12:3`) stays as it is too.
 */
export function conversationTarget(text: string): string {
  const explicit =
    /^[#@]/.test(text) ||
    TASK_REF_PATTERN.test(text) ||
    DOC_REF_PATTERN.test(text) ||
    parseRef(text) !== undefined ||
    UUID_PATTERN.test(text.replace(/(?::\d+){1,2}$/, ""));
  return explicit ? text : `#${text}`;
}

/** Refuses any argument to a command that takes none: done without it, the command would not be what was asked. */
export function noArguments(command: string, args: readonly string[]): void {
  if (args.length > 0) throw new UsageError(`${command} takes no arguments, not "${args.join(" ")}".`);
}

/** Refuses more positional arguments than a command uses, for the same reason; `usage` says what it takes. */
export function atMost(count: number, positionals: readonly string[], usage: string): void {
  if (positionals.length > count) throw new UsageError(`Too many arguments: "${positionals.join(" ")}". ${usage}`);
}
