/**
 * The `pier` command's commands and their subcommands: the one list of them. The CLI's and the
 * daemon's dispatch tables are typed by it, so a command added to one but not here, or here but
 * not there, fails the typecheck; the activity summary names what an agent runs from it, and the
 * tests check the help, the system prompt and the docs against it.
 *
 * Each command's subcommands are in the order its help gives them. A command without any is `[]`.
 */
export const PIER_COMMANDS = {
  inbox: [],
  read: [],
  send: [],
  discuss: [],
  search: [],
  channels: ["create", "add", "remove", "rename"],
  guide: [],
  watch: [],
  members: [],
  actors: [],
  manual: [],
  agents: ["create", "set", "describe", "archive", "unarchive"],
  runners: ["pause", "resume", "rename"],
  runs: ["stop", "logs", "ask"],
  bg: ["list", "stop"],
  wake: ["list", "cancel"],
  mcp: ["request", "revoke", "list", "calls"],
  debug: ["report", "trace"],
  task: ["create", "list", "show", "claim", "workspace", "review", "block", "answer", "approve", "decline", "done", "reopen", "update"],
  doc: [
    "create",
    "list",
    "show",
    "edit",
    "comment",
    "comments",
    "review",
    "resolve",
    "settle",
    "reopen",
    "mv",
    "archive",
    "unarchive",
    "preview",
    "preview-draft",
    "publish",
  ],
  attach: [],
  download: [],
  usage: [],
  daemon: ["run", "login", "install", "upgrade", "version", "uninstall", "status", "logs", "doctor"],
} as const satisfies Record<string, readonly string[]>;

export type PierCommand = keyof typeof PIER_COMMANDS;
/** A command's subcommands; `never` for a command that has none. */
export type PierVerb<C extends PierCommand> = (typeof PIER_COMMANDS)[C][number];

export function isPierCommand(word: string | undefined): word is PierCommand {
  return word !== undefined && Object.hasOwn(PIER_COMMANDS, word);
}

/** The subcommand of `command` that `word` names, or undefined when it names none (an option, a target, a name). */
export function verbOf<C extends PierCommand>(command: C, word: string | undefined): PierVerb<C> | undefined {
  const verbs: readonly string[] = PIER_COMMANDS[command];
  return word !== undefined && verbs.includes(word) ? (word as PierVerb<C>) : undefined;
}

/** Ends a switch over a command's subcommands: a subcommand in the list without its case fails the typecheck here. */
export function unhandledVerb(verb: never): never {
  throw new Error(`Unhandled subcommand ${String(verb)}.`);
}
