/** What several commands take alike: options and their values, conversations named in arguments, and no more arguments than they use. */

import { parseArgs as parseNodeArgs, type ParseArgsConfig } from "node:util";

import { DOC_REF_PATTERN, parseRef, TASK_REF_PATTERN, UUID_PATTERN } from "@pier/shared/protocol";

import { UsageError } from "./api.ts";

/** An argument written as an option is: `--new`, `--new=text`, `-f`, or the `--` that ends them. A list item is not. */
const READS_AS_OPTION = /^(?:--|--?[A-Za-z][\w-]*(?:=[^]*)?)$/;

/**
 * Node's `parseArgs`, which refuses `--old "- item"` because the value starts with a dash, as each item of a Markdown
 * list does (T-1498). Here such a value is taken as it is, unless it reads as an option: then the value may have been
 * left out, and Node's error says so and how to give that text all the same (`--old=--new`).
 */
export const parseArgs: typeof parseNodeArgs = (config) =>
  parseNodeArgs(config?.args === undefined ? config : { ...config, args: withDashedValues(config.args, config.options ?? {}) });

/** The arguments with each value that starts with a dash joined to its option, `--old=- item`, the form Node takes. */
function withDashedValues(args: readonly string[], options: NonNullable<ParseArgsConfig["options"]>): string[] {
  const optionOf = new Map<string, string>(
    Object.entries(options).flatMap(([name, { type, short }]) =>
      type !== "string" ? [] : [[`--${name}`, name] as const, ...(short === undefined ? [] : [[`-${short}`, name] as const])],
    ),
  );
  const joined: string[] = [];
  for (let at = 0; at < args.length; at += 1) {
    const argument = args[at] ?? "";
    if (argument === "--") return [...joined, ...args.slice(at)];
    const name = optionOf.get(argument);
    const value = args[at + 1];
    if (name !== undefined && value !== undefined && value.length > 1 && value.startsWith("-") && !READS_AS_OPTION.test(value)) {
      joined.push(`--${name}=${value}`);
      at += 1;
    } else {
      joined.push(argument);
    }
  }
  return joined;
}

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

/** The number in `--pr 81` or `--pr '#81'`. */
export function pullRequestNumber(given: string): number {
  const digits = given.replace(/^#/, "");
  if (!/^[1-9]\d{0,8}$/.test(digits)) throw new UsageError(`--pr takes a pull request number, not "${given}".`);
  return Number(digits);
}

/** Refuses any argument to a command that takes none: done without it, the command would not be what was asked. */
export function noArguments(command: string, args: readonly string[]): void {
  if (args.length > 0) throw new UsageError(`${command} takes no arguments, not "${args.join(" ")}".`);
}

/** Refuses more positional arguments than a command uses, for the same reason; `usage` says what it takes. */
export function atMost(count: number, positionals: readonly string[], usage: string): void {
  if (positionals.length > count) throw new UsageError(`Too many arguments: "${positionals.join(" ")}". ${usage}`);
}
