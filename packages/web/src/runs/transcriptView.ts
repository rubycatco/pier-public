/**
 * How the Runs page shows one tool call of a Run's transcript (T-926): as what it did, not as the runtime's raw
 * arguments. A shell call reads as its command, a file tool as its path, a search as its pattern; the rest of the
 * arguments wait behind a tap. Runtimes name the same tools differently (Claude Code `Bash` with `command`, Codex
 * `commandExecution` with a raw `zsh -lc "…"` line and `fileChange` with a list, Antigravity `run_command` with
 * `CommandLine`), so this reads every shape the daemon's `activitySummary` knows, and falls back to the arguments
 * as `key: value` lines for any other tool.
 *
 * The daemon cuts a long input with a `… (N more characters)` line, which leaves it no longer valid JSON; the
 * command or path at its start is still read from it.
 */

export interface ToolView {
  /** The tool's name as people read it: an MCP tool as `server · tool`. */
  readonly label: string;
  /** The runtime's own few words on why it made the call, such as Claude Code's `description`. */
  readonly note?: string | undefined;
  /** The one thing the call was about: a command, a path, a pattern, a URL or a query. */
  readonly subject?: string | undefined;
  /** True when `subject` is a shell command. */
  readonly shell: boolean;
  /** Everything else the call was given, as text; empty when nothing is left. */
  readonly details: string;
  /** What `details` is, for the button that opens it. */
  readonly detailsLabel: string;
}

const SHELL_TOOLS = new Set([
  "bash",
  "commandexecution",
  "run_command",
  "run_terminal_command",
  "run_shell_command",
  "shell",
  "local_shell",
  "exec_command",
  "execute",
]);
const EDIT_TOOLS = new Set([
  "edit",
  "multiedit",
  "write",
  "notebookedit",
  "edit_file",
  "write_file",
  "replace",
  "replace_file_content",
  "multi_replace_file_content",
]);
const READ_TOOLS = new Set(["read", "read_file", "view_file", "read_many_files"]);
const SEARCH_TOOLS = new Set(["grep", "glob", "ls", "grep_search", "search_file_content", "find_by_name", "list_dir", "list_directory"]);
const URL_TOOLS = new Set(["webfetch", "web_fetch", "read_url_content"]);
const QUERY_TOOLS = new Set(["websearch", "web_search", "search_web", "google_web_search", "toolsearch"]);
const SUBAGENT_TOOLS = new Set(["agent", "task", "invoke_subagent", "spawn_agent"]);

const COMMAND_KEYS = ["command", "CommandLine", "cmd"] as const;
const NOTE_KEYS = ["description", "toolSummary"] as const;
const PATH_KEYS = ["file_path", "path", "Path", "notebook_path", "TargetFile", "AbsolutePath", "absolute_path", "DirectoryPath"] as const;
const PATTERN_KEYS = ["pattern", "Pattern", "query", "Query", "SearchPath"] as const;
const URL_KEYS = ["url", "Url"] as const;
const QUERY_KEYS = ["query", "Query"] as const;

const CUT_MARK = /\n… \((\d+) more characters\)$/;

type Fields = Readonly<Record<string, unknown>>;

/** Reads one tool entry of a transcript into what the page shows of it. */
export function describeToolCall(tool: string, input: string | undefined, server?: string | null): ToolView {
  const label = toolLabel(tool, server);
  const normalized = tool.trim().toLowerCase();
  const raw = input?.trim() ?? "";
  if (raw === "") return { label, shell: SHELL_TOOLS.has(normalized), details: "", detailsLabel: "Input" };
  const parsed = parseJson(raw);

  if (SHELL_TOOLS.has(normalized)) return shellView(label, raw, parsed);
  if (normalized === "filechange" && Array.isArray(parsed)) return fileChangeView(label, parsed);
  if (normalized === "apply_patch" && typeof parsed !== "object") {
    const files = [...raw.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)].map((match) => match[1]?.trim() ?? "");
    return { label, subject: files.length === 0 ? undefined : files.join(", "), shell: false, details: raw, detailsLabel: "Patch" };
  }
  if (!isFields(parsed)) {
    // Not JSON, or cut short: show the start of what it was given, reading a command or path off it where we can.
    const lead = SHELL_TOOLS.has(normalized) ? undefined : leadingString(raw, PATH_KEYS);
    return lead === undefined
      ? { label, shell: false, details: raw, detailsLabel: "Input" }
      : { label, subject: lead, shell: false, details: raw, detailsLabel: "Input" };
  }

  const note = pickString(parsed, NOTE_KEYS);
  if (EDIT_TOOLS.has(normalized)) return editView(label, parsed, note);
  if (READ_TOOLS.has(normalized)) {
    const path = pickString(parsed, PATH_KEYS) ?? pickString(parsed, ["paths"]);
    const range = lineRange(parsed);
    return withRest(label, note, path === undefined ? undefined : `${path}${range}`, parsed, [...PATH_KEYS, ...NOTE_KEYS, ...RANGE_KEYS], "Input");
  }
  if (SEARCH_TOOLS.has(normalized)) {
    const pattern = pickString(parsed, PATTERN_KEYS);
    const where = pickString(parsed, PATH_KEYS);
    const subject = pattern === undefined ? where : where === undefined ? pattern : `${pattern}  in ${where}`;
    return withRest(label, note, subject, parsed, [...PATTERN_KEYS, ...PATH_KEYS, ...NOTE_KEYS], "Input");
  }
  if (URL_TOOLS.has(normalized)) return withRest(label, note, pickString(parsed, URL_KEYS), parsed, [...URL_KEYS, ...NOTE_KEYS], "Input");
  if (QUERY_TOOLS.has(normalized)) return withRest(label, note, pickString(parsed, QUERY_KEYS), parsed, [...QUERY_KEYS, ...NOTE_KEYS], "Input");
  if (SUBAGENT_TOOLS.has(normalized)) {
    const prompt = pickString(parsed, ["prompt", "Prompt", "message"]);
    const rest = fieldsText(parsed, [...NOTE_KEYS, "prompt", "Prompt", "message"]);
    return { label, note, shell: false, details: [prompt, rest].filter((part) => part !== undefined && part !== "").join("\n\n"), detailsLabel: "Prompt" };
  }
  return withRest(label, note, undefined, parsed, NOTE_KEYS, "Input");
}

/** `mcp__pier__send` and a call Codex sent to server `codex_apps` read as `pier · send`, `codex_apps · github.fetch_pr`. */
export function toolLabel(tool: string, server?: string | null): string {
  const mcp = /^mcp__(.+?)__(.+)$/.exec(tool);
  if (mcp !== null) return `${mcp[1]} · ${mcp[2]}`;
  return server === undefined || server === null || server === "" ? tool : `${server} · ${tool}`;
}

/**
 * The command a shell wrapper runs: `/bin/zsh -lc "cd x && \"y\""` reads as `cd x && "y"`. Anything that is not
 * one wrapper around one quoted argument stays as it is.
 */
export function unwrapShell(command: string): string {
  const match = /^(?:\/(?:usr\/)?bin\/)?(?:ba|z|da)?sh\s+-(?:l?c|cl)\s+([\s\S]+)$/.exec(command.trim());
  const arg = match?.[1];
  if (arg === undefined || arg.length < 2) return command;
  const quote = arg[0];
  if ((quote !== '"' && quote !== "'") || arg[arg.length - 1] !== quote) return command;
  const inner = arg.slice(1, -1);
  if (quote === "'") {
    return inner.replaceAll("'\\''", "").includes("'") ? command : inner.replaceAll("'\\''", "'");
  }
  if (/(?<!\\)(?:\\\\)*"/.test(inner)) return command;
  return inner.replaceAll(/\\(["\\$`\n])/g, "$1");
}

/** A tool's output as the page shows it: what the call printed, and what the runtime's wrapping around it said. */
export interface ToolOutputView {
  readonly text: string;
  /** The exit code the runtime wrote into the output (`Exit code 1`, `Command exited with code 1.`), where it did. */
  readonly exitCode?: number | undefined;
  /** Set when the runtime kept only part of the output, saying how: `cut short by its runtime (35.7KB in all)`. */
  readonly cut?: string | undefined;
}

/** The call an output came from, which tells the runtime's wrapping from what the call printed. */
export interface ToolOutputOf {
  /** The tool's name as the runtime gave it: `Bash`, `run_command`. */
  readonly tool: string;
  /** Whether the runtime counted the call as successful; undefined when it did not say. */
  readonly ok?: boolean | undefined;
}

// Antigravity keeps a long output in a file of its own brain directory, and says so first.
const AGY_CUT = /^The tool's output was truncated due to being too long\. You can find the full output in a file at file:\/\/\S*\/\.gemini\/antigravity\S*\n+Here is a preview with the middle of the output truncated:\n/;
const AGY_EXIT = /^Command exited with code (-?\d+)\.(?:\n+Command output:\n?|\n*$)/;
const CLAUDE_PERSISTED = /^<persisted-output>\nOutput too large \(([^)]+)\)\. Full output saved to: [^\n]+\n+Preview \([^)]*\):\n([\s\S]*?)(?:\n\.\.\.)?\n?<\/persisted-output>$/;
const CLAUDE_EXIT = /^Exit code (-?\d+)(?:\n|$)/;

/**
 * A tool's output without the runtime's own wrapping, which says nothing the page does not show otherwise. Each
 * wrapping is taken off only where its runtime puts it, so a call that prints the same words keeps them: Claude Code
 * ends a shell call that changed directory with `Shell cwd was reset to <dir>`, wraps a long output in
 * `<persisted-output>`, and has its `Bash` say `(Bash completed with no output)` or, for a call it counts as failed,
 * start with `Exit code N`. Antigravity starts every `run_command` output with `Command exited with code N. Command
 * output:`, and any long one with where its whole output is kept in its brain directory. The exit code and that the
 * output was cut are kept apart from the text.
 */
export function cleanToolOutput(output: string, call: ToolOutputOf): ToolOutputView {
  let text = output
    .split("\n")
    .filter((line) => !/^Shell cwd was reset to \S/.test(line))
    .join("\n")
    .replace(/\s+$/, "");
  let cut: string | undefined;
  let exitCode: number | undefined;
  const persisted = CLAUDE_PERSISTED.exec(text);
  if (persisted !== null) {
    cut = `cut short by its runtime (${persisted[1]} in all)`;
    text = (persisted[2] ?? "").replace(/\s+$/, "");
  }
  const agyCut = AGY_CUT.exec(text);
  if (agyCut !== null) {
    cut = "middle left out by its runtime";
    text = text.slice(agyCut[0].length);
  }
  const exit = call.tool === "run_command" ? AGY_EXIT.exec(text) : call.tool === "Bash" && call.ok === false ? CLAUDE_EXIT.exec(text) : null;
  if (exit !== null) {
    exitCode = Number(exit[1]);
    text = text.slice(exit[0].length);
  }
  if (call.tool === "Bash" && text === "(Bash completed with no output)") text = "";
  return { text, ...(exitCode === undefined ? {} : { exitCode }), ...(cut === undefined ? {} : { cut }) };
}

/** Whether `text` shows more than about `lines` lines in a narrow column, so it starts folded with a way to open it. */
export function needsFold(text: string, lines: number): boolean {
  if (lines <= 0) return text !== "";
  const rows = text.split("\n");
  if (rows.length > lines) return true;
  // About 48 characters fit a line of small monospace on a 375 px phone.
  return rows.reduce((sum, row) => sum + Math.max(1, Math.ceil(row.length / 48)), 0) > lines;
}

/** How many lines `text` has, for the button that opens it. */
export function lineCount(text: string): number {
  return text === "" ? 0 : text.split("\n").length;
}

const RANGE_KEYS = ["offset", "limit", "StartLine", "EndLine", "start_line", "end_line"] as const;

function shellView(label: string, raw: string, parsed: unknown): ToolView {
  if (isFields(parsed)) {
    const value = COMMAND_KEYS.map((key) => parsed[key]).find((item) => item !== undefined);
    const command = typeof value === "string" ? value : Array.isArray(value) ? joinArgv(value) : undefined;
    const note = pickString(parsed, NOTE_KEYS);
    return {
      label,
      note,
      subject: command === undefined ? undefined : unwrapShell(command),
      shell: command !== undefined,
      details: fieldsText(parsed, [...COMMAND_KEYS, ...NOTE_KEYS]),
      detailsLabel: "Options",
    };
  }
  if (raw.startsWith("{")) {
    const command = leadingString(raw, COMMAND_KEYS);
    return command === undefined
      ? { label, shell: false, details: raw, detailsLabel: "Input" }
      : { label, subject: unwrapShell(command), shell: true, details: "", detailsLabel: "Options" };
  }
  if (Array.isArray(parsed)) return { label, subject: unwrapShell(joinArgv(parsed)), shell: true, details: "", detailsLabel: "Options" };
  const cut = CUT_MARK.exec(raw);
  const command = cut === null ? raw : raw.slice(0, cut.index);
  return { label, subject: unwrapShell(command) + (cut === null ? "" : " …"), shell: true, details: "", detailsLabel: "Options" };
}

function editView(label: string, fields: Fields, note: string | undefined): ToolView {
  const path = pickString(fields, PATH_KEYS);
  const parts: string[] = [];
  const edits = Array.isArray(fields.edits) ? fields.edits.filter(isFields) : [fields];
  for (const edit of edits) {
    const before = pickString(edit, ["old_string", "TargetContent", "old_str"]);
    const after = pickString(edit, ["new_string", "ReplacementContent", "new_str"]);
    if (before !== undefined || after !== undefined) parts.push(diffText(before ?? "", after ?? ""));
  }
  const content = pickString(fields, ["content", "Content", "CodeContent", "new_source"]);
  if (content !== undefined) parts.push(content);
  const rest = fieldsText(fields, [
    ...PATH_KEYS,
    ...NOTE_KEYS,
    "edits",
    "old_string",
    "new_string",
    "TargetContent",
    "ReplacementContent",
    "old_str",
    "new_str",
    "content",
    "Content",
    "CodeContent",
    "new_source",
    "replace_all",
  ]);
  if (rest !== "") parts.push(rest);
  return { label, note, subject: path, shell: false, details: parts.join("\n\n"), detailsLabel: content !== undefined && edits.length === 1 && parts.length === 1 ? "Content" : "Change" };
}

function fileChangeView(label: string, changes: readonly unknown[]): ToolView {
  const items = changes.filter(isFields);
  const paths = items.map((item) => (typeof item.path === "string" ? item.path : undefined)).filter((path) => path !== undefined);
  const diffs = items.map((item) => (typeof item.diff === "string" ? item.diff : undefined)).filter((diff) => diff !== undefined);
  return { label, subject: paths.length === 0 ? undefined : paths.join(", "), shell: false, details: diffs.join("\n\n"), detailsLabel: "Change" };
}

function withRest(label: string, note: string | undefined, subject: string | undefined, fields: Fields, omit: readonly string[], detailsLabel: string): ToolView {
  return { label, note, subject, shell: false, details: fieldsText(fields, subject === undefined ? NOTE_KEYS : omit), detailsLabel };
}

function signed(text: string, sign: string): string[] {
  return text === "" ? [] : text.split("\n").map((line) => `${sign} ${line}`);
}

function diffText(before: string, after: string): string {
  return [...signed(before, "-"), ...signed(after, "+")].join("\n");
}

function lineRange(fields: Fields): string {
  const start = numberOf(fields.StartLine ?? fields.start_line);
  const end = numberOf(fields.EndLine ?? fields.end_line);
  if (start !== undefined || end !== undefined) return ` · lines ${start ?? 1}–${end ?? ""}`;
  const offset = numberOf(fields.offset);
  const limit = numberOf(fields.limit);
  if (offset === undefined && limit === undefined) return "";
  const from = offset ?? 1;
  return limit === undefined ? ` · from line ${from}` : ` · lines ${from}–${from + limit - 1}`;
}

/** Arguments as `key: value` lines, strings as they are and anything else as JSON, leaving out `omit` and empty ones. */
function fieldsText(fields: Fields, omit: readonly string[]): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (omit.includes(key) || value === undefined || value === null || value === "") continue;
    lines.push(`${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
  }
  return lines.join("\n");
}

function pickString(fields: Fields, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = fields[key];
    if (typeof value === "string" && value.trim() !== "") return value;
    if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")) return value.join(", ");
  }
  return undefined;
}

/** The first of `keys` a cut-short JSON object starts with, unescaped, as far as it goes. */
function leadingString(input: string, keys: readonly string[]): string | undefined {
  const raw = input.replace(CUT_MARK, "");
  for (const key of keys) {
    const match = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)("?)`).exec(raw);
    if (match === null) continue;
    const body = (match[1] ?? "").replace(/\\u?[0-9a-fA-F]{0,3}$|\\$/, "");
    try {
      const text = JSON.parse(`"${body}"`) as string;
      return match[2] === '"' ? text : `${text} …`;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function joinArgv(argv: readonly unknown[]): string {
  const words = argv.map((word) => String(word));
  if (words.length === 3 && /(?:^|\/)(?:ba|z|da)?sh$/.test(words[0] ?? "") && /^-(?:l?c|cl)$/.test(words[1] ?? "")) return words[2] ?? "";
  return words.map((word) => (/^[\w./:=@%+-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`)).join(" ");
}

function parseJson(raw: string): unknown {
  if (!raw.startsWith("{") && !raw.startsWith("[")) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

function isFields(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numberOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
