/**
 * Turns one runtime tool call into a short, safe line about what the root agent
 * is doing right now.
 *
 * Arguments can hold message bodies, private conversation targets, branch names,
 * URLs or credentials, and a pure alphanumeric secret looks just like a script
 * or branch name. Only explicitly enumerated commands, subcommands, in-workspace
 * relative file paths and targets proven to belong to the Run's own visible
 * conversation are shown; everything else falls back to a fixed action phrase.
 */

import { posix } from "node:path";

import { isPierCommand, MAX_RUN_ACTIVITY_LENGTH, verbOf } from "@pier/shared/protocol";

export interface ActivityContext {
  /** Directory the session was opened in. */
  readonly cwd: string;
  /** `<pierHome>/worktrees/<T-n>` for a Task Run, whose repositories sit one directory below it. */
  readonly worktreesRoot?: string | undefined;
  /** The Run's own conversation target (never a `@handle` DM), when known. */
  readonly visibleTarget?: string | undefined;
  /** `T-42` when this Run serves a Task. */
  readonly taskRef?: string | undefined;
}

const SHELL_TOOLS = new Set(["bash", "commandexecution", "run_command", "run_terminal_command", "shell", "execute"]);
const EDIT_TOOLS = new Set([
  "edit",
  "multiedit",
  "write",
  "notebookedit",
  "filechange",
  "edit_file",
  "write_file",
  "replace_file_content",
  "multi_replace_file_content",
  "apply_patch",
]);
const READ_TOOLS = new Set(["read", "read_file", "view_file"]);
const SEARCH_TOOLS = new Set(["grep", "glob", "ls", "grep_search", "find_by_name", "list_dir", "list_directory"]);
const WEB_TOOLS = new Set(["websearch", "webfetch", "web_search", "web_fetch", "search_web", "read_url_content"]);
const SUBAGENT_TOOLS = new Set(["agent", "task", "collabagenttoolcall", "invoke_subagent", "run_workflow", "spawn_agent"]);

const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "ash"]);
const SHELL_WRAPPER_FLAGS = new Set(["-c", "-lc", "-cl"]);

const PACKAGE_MANAGERS = new Set(["pnpm", "npm", "yarn", "bun"]);
const PACKAGE_MANAGER_VALUE_FLAGS = new Set(["--filter", "-F", "-C", "--dir", "--prefix", "--workspace", "-w"]);
const PACKAGE_MANAGER_BOOLEAN_FLAGS = new Set(["-s", "--silent", "-r", "--recursive", "--frozen-lockfile", "--if-present"]);
const PACKAGE_MANAGER_COMMANDS = new Set([
  "install",
  "ci",
  "add",
  "remove",
  "build",
  "check",
  "test",
  "test:pg",
  "test:unit",
  "test:e2e",
  "typecheck",
  "lint",
  "format",
  "dev",
  "start",
  "clean",
  "db:generate",
  "db:migrate",
]);

const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree"]);
const GIT_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "fetch",
  "pull",
  "push",
  "rebase",
  "merge",
  "checkout",
  "switch",
  "branch",
  "worktree",
  "add",
  "commit",
  "reset",
  "restore",
  "stash",
  "cherry-pick",
  "tag",
  "rev-parse",
]);

const GH_GROUPS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["pr", new Set(["create", "view", "list", "checks", "diff", "comment", "edit", "merge", "ready", "close", "reopen"])],
  ["issue", new Set(["create", "view", "list", "comment", "edit", "close", "reopen"])],
  ["run", new Set(["view", "list", "watch"])],
  ["repo", new Set(["view", "clone"])],
]);
const GH_SINGLE = new Set(["status", "api"]);

const DOCKER_COMPOSE_VALUE_FLAGS = new Set(["-p", "--project-name", "-f", "--file", "--env-file", "--profile", "--project-directory"]);
const DOCKER_COMPOSE_VERBS = new Set(["up", "down", "ps", "logs", "build", "stop", "restart"]);
const DOCKER_VERBS = new Set(["build", "ps", "logs", "pull", "run"]);
const BUILD_TOOL_VERBS = new Set(["build", "check", "test", "clippy", "fmt", "vet", "run"]);
const SINGLE_VERB_TOOLS = new Set(["vitest", "jest", "pytest", "tsc", "oxlint", "eslint", "prettier", "make"]);

const PIER_READ_SEND_VALUE_FLAGS = new Set(["--after", "--before", "--limit"]);

const CHANNEL_OR_THREAD_PATTERN = /^#[a-z0-9][a-z0-9_-]{0,31}(?::[1-9]\d{0,14})?$/i;
const TASK_OR_DOC_REF_PATTERN = /^[TD]-[1-9]\d{0,14}$/i;
const ENV_ASSIGNMENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
// oxlint-disable-next-line no-control-regex -- Rejects control characters in raw tool arguments.
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;

/** Cuts a single-line summary to `MAX_RUN_ACTIVITY_LENGTH` characters. */
export function clipActivity(text: string): string {
  const flat = text.replaceAll(/\s+/g, " ").trim();
  if (flat.length <= MAX_RUN_ACTIVITY_LENGTH) return flat;
  return `${flat.slice(0, MAX_RUN_ACTIVITY_LENGTH - 1).trimEnd()}…`;
}

/** Summarizes a tool call in Pier's fixed vocabulary. */
export function summarizeToolCall(tool: string, input: string | undefined, context: ActivityContext): string {
  const normalized = tool.trim().toLowerCase();
  if (SHELL_TOOLS.has(normalized)) return clipActivity(summarizeShellInput(normalized, input, context));
  if (EDIT_TOOLS.has(normalized)) {
    const path = extractFilePath(normalized, input);
    const relative = path === undefined ? undefined : normalizeInRepoPath(path, context);
    return clipActivity(relative === undefined ? "Editing a file" : `Editing ${relative}`);
  }
  if (READ_TOOLS.has(normalized)) {
    const path = extractFilePath(normalized, input);
    const relative = path === undefined ? undefined : normalizeInRepoPath(path, context);
    return clipActivity(relative === undefined ? "Reading a file" : `Reading ${relative}`);
  }
  if (SEARCH_TOOLS.has(normalized)) return "Searching files";
  if (WEB_TOOLS.has(normalized)) return "Searching the web";
  if (SUBAGENT_TOOLS.has(normalized)) return "Running sub-agent";
  if (normalized === "sleep") return "Waiting…";
  return "Using a tool";
}

function parseJsonObject(input: string | undefined): Record<string, unknown> | undefined {
  if (input === undefined || !input.trimStart().startsWith("{")) return undefined;
  try {
    const parsed: unknown = JSON.parse(input);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function summarizeShellInput(tool: string, input: string | undefined, context: ActivityContext): string {
  if (input === undefined || input.trim() === "") return "Running command";
  let rawCommand: string | undefined;
  const parsed = parseJsonObject(input);
  if (parsed !== undefined) {
    for (const key of ["command", "CommandLine", "cmd"]) {
      if (Object.hasOwn(parsed, key) && typeof parsed[key] === "string") {
        rawCommand = parsed[key];
        break;
      }
    }
  } else if (tool === "commandexecution" && !input.trimStart().startsWith("[")) {
    rawCommand = input;
  }
  return rawCommand === undefined ? "Running command" : summarizeCommand(rawCommand, context);
}

function extractFilePath(tool: string, input: string | undefined): string | undefined {
  if (input === undefined || input.trim() === "") return undefined;
  if (tool === "filechange" && input.trimStart().startsWith("[")) {
    try {
      const changes: unknown = JSON.parse(input);
      if (!Array.isArray(changes) || changes.length === 0) return undefined;
      const first = changes[0];
      return typeof first === "object" && first !== null && typeof (first as { path?: unknown }).path === "string"
        ? (first as { path: string }).path
        : undefined;
    } catch {
      return undefined;
    }
  }
  const parsed = parseJsonObject(input);
  if (parsed === undefined) return undefined;
  for (const key of ["file_path", "path", "Path", "notebook_path", "TargetFile"]) {
    if (Object.hasOwn(parsed, key) && typeof parsed[key] === "string") return parsed[key];
  }
  return undefined;
}

/**
 * Returns a normalized path inside the Run's workspace or working directory,
 * or undefined when the path is outside it or cannot be trusted.
 */
export function normalizeInRepoPath(rawPath: string, context: ActivityContext): string | undefined {
  const trimmed = rawPath.trim();
  if (trimmed === "" || CONTROL_CHAR_PATTERN.test(trimmed) || trimmed.includes("\\")) return undefined;
  if (trimmed.startsWith("~") || /^[a-zA-Z]+:/.test(trimmed)) return undefined;
  if (trimmed.split("/").includes("..")) return undefined;

  if (trimmed.startsWith("/")) {
    const normalized = posix.normalize(trimmed);
    if (context.worktreesRoot !== undefined && context.worktreesRoot.startsWith("/")) {
      const root = `${posix.normalize(context.worktreesRoot).replace(/\/+$/, "")}/`;
      if (normalized.startsWith(root)) {
        const insideWorktree = normalized.slice(root.length);
        const slash = insideWorktree.indexOf("/");
        if (slash > 0) {
          const relative = insideWorktree.slice(slash + 1);
          if (isSafeRelativePath(relative)) return relative;
        }
      }
    }
    if (context.cwd.startsWith("/")) {
      const cwdRoot = `${posix.normalize(context.cwd).replace(/\/+$/, "")}/`;
      if (normalized.startsWith(cwdRoot)) {
        const relative = normalized.slice(cwdRoot.length);
        if (isSafeRelativePath(relative)) return relative;
      }
    }
    return undefined;
  }

  const relative = posix.normalize(trimmed);
  return isSafeRelativePath(relative) ? relative : undefined;
}

function isSafeRelativePath(path: string): boolean {
  return path !== "" && path !== "." && path !== ".." && !path.startsWith("../") && !path.startsWith("/");
}

interface ShellToken {
  readonly value: string;
  readonly quoted: boolean;
  /** True when shell parameter or command expansion (`$VAR`, `$(…)`, backticks) was seen. */
  readonly expanded: boolean;
}

interface ShellClause {
  readonly tokens: readonly ShellToken[];
  readonly separator?: "&&" | "||" | "|" | ";" | "&" | undefined;
}

function firstCommandLine(raw: string): string | undefined {
  const line = raw.split(/\r?\n/, 1)[0];
  if (line === undefined || CONTROL_CHAR_PATTERN.test(line)) return undefined;
  return stripUnquotedHeredoc(line).trim();
}

function stripUnquotedHeredoc(line: string): string {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") i += 1;
      else if (ch === '"') quote = null;
      continue;
    }
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "<" && line[i + 1] === "<") return line.slice(0, i);
  }
  return line;
}

function tokenizeClauses(line: string): ShellClause[] | undefined {
  if (line === "") return undefined;
  const clauses: ShellClause[] = [];
  let tokens: ShellToken[] = [];
  let value = "";
  let inToken = false;
  let quoted = false;
  let expanded = false;
  let redirected = false;

  const pushToken = (): void => {
    if (!inToken) return;
    if (!redirected) tokens.push({ value, quoted, expanded });
    value = "";
    inToken = false;
    quoted = false;
    expanded = false;
  };
  const finishClause = (separator?: ShellClause["separator"]): void => {
    pushToken();
    clauses.push({ tokens, separator });
    tokens = [];
    redirected = false;
  };

  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i] as string;
    if (ch === " " || ch === "\t") {
      pushToken();
      continue;
    }
    if (ch === "'") {
      inToken = true;
      quoted = true;
      i += 1;
      while (i < line.length && line[i] !== "'") {
        value += line[i] as string;
        i += 1;
      }
      if (i >= line.length) return undefined;
      continue;
    }
    if (ch === '"') {
      inToken = true;
      quoted = true;
      i += 1;
      while (i < line.length && line[i] !== '"') {
        const inner = line[i] as string;
        if (inner === "\\") {
          const next = line[i + 1];
          if (next === undefined) return undefined;
          value += next;
          i += 2;
          continue;
        }
        if (inner === "$" || inner === "`") expanded = true;
        value += inner;
        i += 1;
      }
      if (i >= line.length) return undefined;
      continue;
    }
    if (ch === "(" || ch === ")") return undefined;
    if (ch === "&" && line[i + 1] === "&") {
      finishClause("&&");
      i += 1;
      continue;
    }
    if (ch === "|" && line[i + 1] === "|") {
      finishClause("||");
      i += 1;
      continue;
    }
    if (ch === "|" || ch === ";" || ch === "&") {
      finishClause(ch);
      continue;
    }
    if (ch === ">" || ch === "<") {
      pushToken();
      redirected = true;
      if (line[i + 1] === ch) i += 1;
      continue;
    }
    if (ch === "\\") {
      const next = line[i + 1];
      if (next === undefined) return undefined;
      inToken = true;
      value += next;
      i += 1;
      continue;
    }
    inToken = true;
    if (ch === "$" || ch === "`") expanded = true;
    value += ch;
  }
  finishClause(undefined);
  return clauses;
}

function stripLeadingEnv(tokens: readonly ShellToken[]): readonly ShellToken[] {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] as ShellToken;
    if (!token.quoted && ENV_ASSIGNMENT_PATTERN.test(token.value)) {
      index += 1;
      continue;
    }
    if (!token.expanded && posix.basename(token.value) === "env") {
      index += 1;
      while (index < tokens.length) {
        const flag = tokens[index] as ShellToken;
        if (flag.value === "-i" || flag.value === "--ignore-environment" || flag.value.startsWith("--unset=")) {
          index += 1;
        } else if (flag.value === "-u") {
          index += 2;
        } else if (!flag.quoted && ENV_ASSIGNMENT_PATTERN.test(flag.value)) {
          index += 1;
        } else {
          break;
        }
      }
      continue;
    }
    break;
  }
  return tokens.slice(index);
}

function unwrapShellWrapper(clauses: readonly ShellClause[]): readonly ShellClause[] | undefined {
  if (clauses.length !== 1) return clauses;
  const words = stripLeadingEnv(clauses[0]?.tokens ?? []);
  if (words.length !== 3) return clauses;
  const [shell, flag, script] = words as [ShellToken, ShellToken, ShellToken];
  if (shell.expanded || flag.expanded || script.expanded) return undefined;
  if (!SHELL_WRAPPERS.has(posix.basename(shell.value)) || !SHELL_WRAPPER_FLAGS.has(flag.value)) return clauses;
  const innerLine = firstCommandLine(script.value);
  return innerLine === undefined ? undefined : tokenizeClauses(innerLine);
}

/** Summarizes a shell command using a strict allowlist of binaries and subcommands. */
export function summarizeCommand(rawCommand: string, context: ActivityContext): string {
  const line = firstCommandLine(rawCommand);
  if (line === undefined) return "Running command";
  const outer = tokenizeClauses(line);
  if (outer === undefined) return "Running command";
  const clauses = unwrapShellWrapper(outer);
  if (clauses === undefined || clauses.length === 0) return "Running command";

  let clauseIndex = 0;
  let words = stripLeadingEnv(clauses[0]?.tokens ?? []);
  while (
    clauseIndex < clauses.length - 1 &&
    clauses[clauseIndex]?.separator === "&&" &&
    words[0]?.expanded === false &&
    words[0].value === "cd" &&
    words.length <= 2
  ) {
    clauseIndex += 1;
    words = stripLeadingEnv(clauses[clauseIndex]?.tokens ?? []);
  }

  const head = words[0];
  if (head === undefined || head.expanded) return "Running command";
  const bin = posix.basename(head.value);
  const args = words.slice(1);

  if (bin === "pier") return summarizePierCommand(args, context);
  if (PACKAGE_MANAGERS.has(bin)) return summarizePackageManager(bin, args);
  if (bin === "git") return summarizeGitCommand(args);
  if (bin === "gh") return summarizeGhCommand(args);
  if (bin === "docker") return summarizeDockerCommand(args);
  if (bin === "cargo" || bin === "go") {
    const verb = args[0];
    return verb !== undefined && !verb.expanded && BUILD_TOOL_VERBS.has(verb.value) ? `Running ${bin} ${verb.value}` : `Running ${bin}`;
  }
  if (SINGLE_VERB_TOOLS.has(bin)) return `Running ${bin}`;
  return "Running command";
}

function summarizePierCommand(args: readonly ShellToken[], context: ActivityContext): string {
  const rest = args[0]?.value === "--json" ? args.slice(1) : args;
  const sub = rest[0];
  if (sub === undefined || sub.expanded) return "pier";
  const name = sub.value;
  const tail = rest.slice(1);

  if (name === "send" || name === "read" || name === "discuss") {
    const target = findFirstPositional(tail, name === "discuss" ? new Set() : PIER_READ_SEND_VALUE_FLAGS);
    const shown = target === undefined ? undefined : provenVisibleTarget(target, context);
    return shown === undefined ? `pier ${name}` : `pier ${name} ${shown}`;
  }
  if (name === "task") {
    const verb = literalVerb("task", tail[0]);
    if (verb === undefined) return "pier task";
    const ref = context.taskRef?.toUpperCase();
    const namesOwnTask =
      ref !== undefined && tail.slice(1).some((token) => !token.expanded && token.value.toUpperCase() === ref);
    return namesOwnTask ? `pier task ${verb} ${ref}` : `pier task ${verb}`;
  }
  if (name === "doc") {
    const verb = literalVerb("doc", tail[0]);
    if (verb === undefined) return "pier doc";
    const visibleDoc =
      context.visibleTarget !== undefined && /^D-[1-9]\d{0,14}$/i.test(context.visibleTarget)
        ? context.visibleTarget.toUpperCase()
        : undefined;
    const namesOwnDoc =
      visibleDoc !== undefined && tail.slice(1).some((token) => !token.expanded && token.value.toUpperCase() === visibleDoc);
    return namesOwnDoc ? `pier doc ${verb} ${visibleDoc}` : `pier doc ${verb}`;
  }
  if (!isPierCommand(name)) return "pier";
  // Only a subcommand is named: what follows any other first word (a process's name, a target) stays unsaid.
  const verb = literalVerb(name, tail[0]);
  return verb === undefined ? `pier ${name}` : `pier ${name} ${verb}`;
}

/** The subcommand a token names, as the one list of them in `@pier/shared/protocol` has it, when written out. */
function literalVerb(command: Parameters<typeof verbOf>[0], token: ShellToken | undefined): string | undefined {
  return token === undefined || token.expanded ? undefined : verbOf(command, token.value);
}

function findFirstPositional(tokens: readonly ShellToken[], valueFlags: ReadonlySet<string>): ShellToken | undefined {
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i] as ShellToken;
    if (valueFlags.has(token.value)) {
      i += 1;
      continue;
    }
    if (token.value.startsWith("-")) continue;
    return token;
  }
  return undefined;
}

/**
 * Formats a `pier send` / `pier read` target only when it is proven to be the
 * Run's own visible non-DM conversation (or a thread under its channel).
 */
function provenVisibleTarget(token: ShellToken, context: ActivityContext): string | undefined {
  if (token.expanded) return undefined;
  const raw = token.value;
  if (CHANNEL_OR_THREAD_PATTERN.test(raw)) {
    const visible = context.visibleTarget;
    if (visible === undefined || !visible.startsWith("#")) return undefined;
    const rawLower = raw.toLowerCase();
    const visibleLower = visible.toLowerCase();
    const rawChannel = rawLower.split(":", 1)[0];
    const visibleChannel = visibleLower.split(":", 1)[0];
    if (rawLower !== visibleLower && rawChannel !== visibleChannel) return undefined;
    return `'${raw}'`;
  }
  if (TASK_OR_DOC_REF_PATTERN.test(raw)) {
    const upper = raw.toUpperCase();
    if (context.taskRef?.toUpperCase() === upper || context.visibleTarget?.toUpperCase() === upper) return upper;
  }
  return undefined;
}

function summarizePackageManager(bin: string, args: readonly ShellToken[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] as ShellToken;
    if (token.expanded) return `Running ${bin}`;
    if (token.value === "run" || PACKAGE_MANAGER_BOOLEAN_FLAGS.has(token.value)) continue;
    if (PACKAGE_MANAGER_VALUE_FLAGS.has(token.value)) {
      i += 1;
      continue;
    }
    if (token.value.startsWith("--filter=") || token.value.startsWith("--dir=")) continue;
    if (token.value.startsWith("-")) return `Running ${bin}`;
    return PACKAGE_MANAGER_COMMANDS.has(token.value) ? `Running ${bin} ${token.value}` : `Running ${bin}`;
  }
  return `Running ${bin}`;
}

function summarizeGitCommand(args: readonly ShellToken[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i] as ShellToken;
    if (token.expanded) return "Running git";
    if (token.value === "--no-pager") continue;
    if (GIT_VALUE_FLAGS.has(token.value)) {
      i += 1;
      continue;
    }
    if (token.value.startsWith("-")) return "Running git";
    return GIT_SUBCOMMANDS.has(token.value) ? `Running git ${token.value}` : "Running git";
  }
  return "Running git";
}

function summarizeGhCommand(args: readonly ShellToken[]): string {
  const first = args[0];
  if (first === undefined || first.expanded) return "Running gh";
  if (GH_SINGLE.has(first.value)) return `Running gh ${first.value}`;
  const group = GH_GROUPS.get(first.value);
  if (group === undefined) return "Running gh";
  const second = args[1];
  return second !== undefined && !second.expanded && group.has(second.value)
    ? `Running gh ${first.value} ${second.value}`
    : "Running gh";
}

function summarizeDockerCommand(args: readonly ShellToken[]): string {
  const first = args[0];
  if (first === undefined || first.expanded) return "Running docker";
  if (first.value === "compose") {
    for (let i = 1; i < args.length; i += 1) {
      const token = args[i] as ShellToken;
      if (token.expanded) return "Running docker";
      if (DOCKER_COMPOSE_VALUE_FLAGS.has(token.value)) {
        i += 1;
        continue;
      }
      if (token.value.startsWith("-")) continue;
      return DOCKER_COMPOSE_VERBS.has(token.value) ? `Running docker compose ${token.value}` : "Running docker";
    }
    return "Running docker";
  }
  return DOCKER_VERBS.has(first.value) ? `Running docker ${first.value}` : "Running docker";
}
