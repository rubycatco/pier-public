/**
 * A `pier-view` block in a Doc (T-705, D-114 §3; kept after its trial, T-1458): a few lines of
 * `key: value` that say which Tasks to show and how. The app's Doc page shows the block as a live view of those
 * Tasks, and `pier doc show` prints the Tasks it selects after the Doc; everywhere else it is code.
 *
 * - `filter` takes the options of `pier task list` without their `--`, separated by spaces, and they mean what
 *   they mean there: `status=open,waiting`, `assignee=@ada`, `mine`, `home=#general`, `label=phase=b`,
 *   `waiting-on-me`, `ready`. They become the query of `GET /api/tasks`, so the server decides which Tasks match
 *   and which the reader may see. Without it, the Tasks not closed, as `pier task list`.
 * - `group`: `status` (the default), `home`, `assignee` or `label:<name>`. `sort`: `updated` (the default) or
 *   `waiting-age`. `show`: the full list of what a card adds, out of `assignee`, `pr` and `label:<name>`; without it,
 *   `assignee, pr`. `layout`: `columns` (the default) or `list`.
 * - A key, a value or a line it does not know is an error that names the line; nothing is guessed.
 */

import { OPEN_TASK_STATUSES, TASK_STATUSES, type TaskDto, type TaskStatus } from "./tasks.ts";

export const TASK_VIEW_LANGUAGE = "pier-view";
/** As many as the Board reads of the Tasks not closed; the server sends the newest first. */
export const TASK_VIEW_LIMIT = 200;

export const TASK_VIEW_KEYS = ["filter", "group", "sort", "show", "layout"] as const;
export type TaskViewKey = (typeof TASK_VIEW_KEYS)[number];

export type TaskViewGroup =
  | { readonly by: "status" | "home" | "assignee" }
  | { readonly by: "label"; readonly name: string };

export interface TaskView {
  /** The query of `GET /api/tasks`, `limit` included. */
  readonly query: string;
  /** The block's line that holds the filter, counted from 1; undefined when it has none. */
  readonly filterLine: number | undefined;
  readonly group: TaskViewGroup;
  readonly sort: "updated" | "waiting-age";
  readonly show: { readonly assignee: boolean; readonly pr: boolean; readonly labels: readonly string[] };
  readonly layout: "columns" | "list";
}

export type ParsedTaskView =
  | { readonly ok: true; readonly view: TaskView }
  | { readonly ok: false; readonly line: number | undefined; readonly message: string };

/** A function, not a list made when the module loads: a module that does nothing on load stays out of the page's first JS. */
const statusWords = (): readonly string[] => [...TASK_STATUSES, "open", "all"];
const FILTERS = "status=…, assignee=@…, mine, home=#…, label=name=value, waiting-on-me or ready";

/** What a block says, or the first thing wrong in it. */
export function parseTaskView(source: string): ParsedTaskView {
  const given = new Map<TaskViewKey, { readonly line: number; readonly value: string }>();
  const lines = source.split("\n");
  for (const [index, raw] of lines.entries()) {
    const text = raw.trim();
    const line = index + 1;
    if (text === "") continue;
    const colon = text.indexOf(":");
    if (colon < 1) return refused(line, `Write each line as key: value, such as "group: home", not "${text}".`);
    const key = text.slice(0, colon).trim();
    if (!(TASK_VIEW_KEYS as readonly string[]).includes(key)) {
      return refused(line, `Unknown key "${key}". Use filter, group, sort, show or layout.`);
    }
    if (given.has(key as TaskViewKey)) return refused(line, `${key} is given twice.`);
    given.set(key as TaskViewKey, { line, value: text.slice(colon + 1).trim() });
  }

  const filter = given.get("filter");
  const query = filter === undefined ? { ok: true as const, params: [] } : filterQuery(filter.value);
  if (!query.ok) return refused(filter?.line, query.message);

  const group = given.get("group");
  const grouping = group === undefined ? { by: "status" as const } : groupOf(group.value);
  if (grouping === undefined) {
    return refused(group?.line, `Unknown group "${group?.value}". Use status, home, assignee or label:<name>.`);
  }

  const sort = given.get("sort")?.value ?? "updated";
  if (sort !== "updated" && sort !== "waiting-age") {
    return refused(given.get("sort")?.line, `Unknown sort "${sort}". Use updated or waiting-age.`);
  }

  const layout = given.get("layout")?.value ?? "columns";
  if (layout !== "columns" && layout !== "list") {
    return refused(given.get("layout")?.line, `Unknown layout "${layout}". Use columns or list.`);
  }

  const shown = given.get("show");
  const show = shown === undefined ? { assignee: true, pr: true, labels: [] } : showOf(shown.value);
  if ("message" in show) return refused(shown?.line, show.message);

  const params = [...query.params, ["limit", String(TASK_VIEW_LIMIT)] as const];
  return {
    ok: true,
    view: {
      query: params.map(([name, value]) => `${name}=${encodeURIComponent(value)}`).join("&"),
      filterLine: filter?.line,
      group: grouping,
      sort,
      show,
      layout,
    },
  };
}

const refused = (line: number | undefined, message: string): ParsedTaskView => ({
  ok: false,
  line,
  message: line === undefined ? message : `Line ${line}: ${message}`,
});

type FilterQuery =
  | { readonly ok: true; readonly params: readonly (readonly [string, string])[] }
  | { readonly ok: false; readonly message: string };

/** The filter's terms as `GET /api/tasks` takes them, mapped as `pier task list` maps its options. */
function filterQuery(value: string): FilterQuery {
  const params = new Map<string, string>();
  const seen = new Set<string>();
  for (const term of value.split(/\s+/).filter((part) => part !== "")) {
    const equals = term.indexOf("=");
    const name = equals === -1 ? term : term.slice(0, equals);
    const argument = equals === -1 ? undefined : term.slice(equals + 1);
    if (seen.has(name)) return { ok: false, message: `${name} is given twice in the filter.` };
    seen.add(name);
    const flag = name === "mine" || name === "waiting-on-me" || name === "ready";
    if (flag !== (argument === undefined)) {
      return {
        ok: false,
        message: flag ? `${name} takes no value: write just "${name}".` : `Give ${name} a value, as ${name}=…, not "${term}".`,
      };
    }
    switch (name) {
      case "status": {
        const words = argument!.split(",");
        const unknown = words.find((word) => !statusWords().includes(word));
        if (unknown !== undefined) {
          return { ok: false, message: `Unknown status "${unknown}". Use ${statusWords().join(", ")}, separated by commas.` };
        }
        // `open` alone is what the server reads without a status; beside others it is the statuses not closed.
        if (words.length === 1 && words[0] === "open") break;
        const statuses = words.includes("all")
          ? ["all"]
          : [...new Set(words.flatMap((word) => (word === "open" ? OPEN_TASK_STATUSES : [word as TaskStatus])))];
        params.set("status", statuses.join(","));
        break;
      }
      case "assignee":
      case "mine":
        if (params.has("assignee")) return { ok: false, message: "Use mine or assignee, not both." };
        if (name === "assignee" && !/^@?[^\s@]+$/.test(argument!)) {
          return { ok: false, message: `Name the assignee as assignee=@handle, not "${term}".` };
        }
        params.set("assignee", name === "mine" ? "me" : argument!.replace(/^@/, ""));
        break;
      case "home":
        params.set("home", /^[#@]/.test(argument!) ? argument! : `#${argument!}`);
        break;
      case "label":
        if (!/^[^=]+=.+$/.test(argument!)) return { ok: false, message: `Give the label as label=name=value, not "${term}".` };
        params.set("label", argument!);
        break;
      case "waiting-on-me":
        params.set("waiting_for", "me");
        break;
      case "ready":
        params.set("ready", "true");
        break;
      default:
        return { ok: false, message: `Unknown filter "${name}". Use ${FILTERS}.` };
    }
  }
  return { ok: true, params: [...params] };
}

function groupOf(value: string): TaskViewGroup | undefined {
  if (value === "status" || value === "home" || value === "assignee") return { by: value };
  const name = /^label:(\S+)$/.exec(value)?.[1];
  return name === undefined ? undefined : { by: "label", name };
}

function showOf(value: string): TaskView["show"] | { readonly message: string } {
  const show = { assignee: false, pr: false, labels: [] as string[] };
  for (const item of value.split(",").map((part) => part.trim()).filter((part) => part !== "")) {
    const label = /^label:(\S+)$/.exec(item)?.[1];
    if (item === "assignee") show.assignee = true;
    else if (item === "pr") show.pr = true;
    else if (label !== undefined) show.labels.push(label);
    else return { message: `Unknown item "${item}" in show. Use assignee, pr or label:<name>, separated by commas.` };
  }
  return show;
}

export type TaskViewTask = Pick<TaskDto, "status" | "home" | "assignee" | "labels" | "updated_at" | "waiting_since">;

export interface TaskViewGroupOf<T> {
  /** Tells groups apart; stable while the Tasks change. */
  readonly key: string;
  readonly title: string;
  readonly tasks: readonly T[];
}

const STATUS_ORDER: readonly TaskStatus[] = ["waiting", "in_progress", "todo", "backlog", "done", "canceled"];
const STATUS_TITLES: Record<TaskStatus, string> = {
  waiting: "Waiting",
  in_progress: "In progress",
  todo: "To do",
  backlog: "Backlog",
  done: "Done",
  canceled: "Canceled",
};

/**
 * The Tasks in their groups, each sorted as the view says. Groups with no Task are left out. By status, in the
 * order of a Task's way to done; otherwise by name, with the group of Tasks that have none (no Home, nobody, no
 * such label) last.
 */
export function groupTaskView<T extends TaskViewTask>(tasks: readonly T[], view: Pick<TaskView, "group" | "sort">): TaskViewGroupOf<T>[] {
  const groups = new Map<string, { title: string; rank: number; tasks: T[] }>();
  for (const task of tasks) {
    const { key, title, rank } = groupKey(task, view.group);
    const group = groups.get(key) ?? { title, rank, tasks: [] };
    group.tasks.push(task);
    groups.set(key, group);
  }
  return [...groups]
    .toSorted(([, one], [, other]) => (one.rank === other.rank ? 0 : one.rank - other.rank) || compareText(one.title, other.title))
    .map(([key, group]) => ({ key, title: group.title, tasks: group.tasks.toSorted(view.sort === "updated" ? byUpdated : byWaitingAge) }));
}

/** A group's key, title and rank: groups of the same rank go by title, and the group of those without one is last. */
function groupKey(task: TaskViewTask, group: TaskViewGroup): { key: string; title: string; rank: number } {
  switch (group.by) {
    case "status":
      return { key: task.status, title: STATUS_TITLES[task.status], rank: STATUS_ORDER.indexOf(task.status) };
    case "home":
      return task.home === null
        ? { key: "", title: "Everyone", rank: Infinity }
        : { key: task.home.id, title: task.home.target, rank: 0 };
    case "assignee":
      return task.assignee === null
        ? { key: "", title: "Nobody", rank: Infinity }
        : { key: task.assignee, title: `@${task.assignee}`, rank: 0 };
    case "label": {
      const value = Object.hasOwn(task.labels, group.name) ? task.labels[group.name] : undefined;
      return value === undefined
        ? { key: "", title: `No ${group.name}`, rank: Infinity }
        : { key: `=${value}`, title: value, rank: 0 };
    }
  }
}

const compareText = (one: string, other: string): number => (one < other ? -1 : one > other ? 1 : 0);
const byUpdated = (one: TaskViewTask, other: TaskViewTask): number => Date.parse(other.updated_at) - Date.parse(one.updated_at);
/** The longest wait first; Tasks not waiting after them, the last updated first. */
const byWaitingAge = (one: TaskViewTask, other: TaskViewTask): number => {
  if (one.waiting_since !== null && other.waiting_since !== null) return Date.parse(one.waiting_since) - Date.parse(other.waiting_since);
  if (one.waiting_since !== null) return -1;
  if (other.waiting_since !== null) return 1;
  return byUpdated(one, other);
};

/** A `pier-view` block of a Doc's text: the line its opening fence is on, counted from 1, and what it holds. */
export interface TaskViewBlock {
  readonly line: number;
  readonly source: string;
}

const FENCE = /^( {0,3})(`{3,}|~{3,})(.*)$/;

/** The same, with the spaces after the marker apart. */
const LIST_ITEM_MARKER = /^( {0,3}(?:[-+*]|\d{1,9}[.)]))(?:( +)|$)/;
/** A thematic break, such as `---` or `* * *`: no list item, though it may start like one. */
const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/;
/** HTML blocks that end at the line holding a marker (CommonMark's kinds 1 to 5), by what starts them. */
const HTML_UNTIL_MARKER: readonly (readonly [RegExp, RegExp])[] = [
  [/^ {0,3}<(?:pre|script|style|textarea)(?:[ \t>]|$)/i, /<\/(?:pre|script|style|textarea)>/i],
  [/^ {0,3}<!--/, /-->/],
  [/^ {0,3}<\?/, /\?>/],
  [/^ {0,3}<![A-Za-z]/, />/],
  [/^ {0,3}<!\[CDATA\[/, /]]>/],
];
/** HTML blocks that end at a blank line: a block-level tag (kind 6), or any whole tag alone on its line (kind 7). */
const HTML_BLOCK_TAG =
  /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h[1-6]|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[ \t]|\/?>|$)/i;
const HTML_WHOLE_TAG =
  /^ {0,3}(?:<[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[A-Za-z_:][\w.:-]*(?:[ \t]*=[ \t]*(?:[^\s"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t]*\/?>|<\/[A-Za-z][A-Za-z0-9-]*[ \t]*>)[ \t]*$/;

/**
 * Where an HTML block starting at `text` ends: at a line matching the marker (that line included), or at a blank line.
 * Undefined when `text` starts none. A lone tag does not start one in the middle of a paragraph.
 */
function htmlBlockEnd(text: string, inParagraph: boolean): RegExp | "blank" | undefined {
  const marked = HTML_UNTIL_MARKER.find(([start]) => start.test(text));
  if (marked !== undefined) return marked[1];
  if (HTML_BLOCK_TAG.test(text) || (!inParagraph && HTML_WHOLE_TAG.test(text))) return "blank";
  return undefined;
}

/** A line that starts a block of its own, so it cannot continue a list item's paragraph lazily. */
const BLOCK_START = /^(?:#{1,6}(?:[ \t]|$)|>|`{3,}|~{3,}|(?:[-*_][ \t]*){3,}$)/;

/**
 * The text's top-level `pier-view` blocks, with fences read as the Doc's outline reads them (`docOutline.ts`): a block
 * inside a longer fence is code in that one. Only a fence that starts at the first column of its line is a view: one in
 * a quote or a list item is code, on the page as here. Empty blocks are left out, as the page shows them as code.
 *
 * Lists are followed only as far as that needs. An item's content starts at the column after its marker; a line less
 * indented than that ends the item after a blank line, or when it starts a block of its own. A fence inside an item
 * ends with the item; any other fence runs to its closing line, whatever the lines between them look like. HTML blocks
 * (CommonMark's seven kinds) are text, fences in them included.
 *
 * It finds the blocks the page's Markdown (remark) shows as views: `packages/web/src/messages/taskViewBlocks.test.ts`
 * compares the two on fixed and on generated texts. Change both together.
 */
export function taskViewBlocks(content: string): TaskViewBlock[] {
  const blocks: TaskViewBlock[] = [];
  /** `base`: the content column of the list item the fence is in, 0 at the top level. */
  let open: { marker: string; base: number; line: number; view: boolean; lines: string[] } | undefined;
  /** The content column of the innermost list item, while one is open. */
  let item: number | undefined;
  let afterBlank = false;
  // An HTML block's text is shown as it is written: no fence in it counts (`htmlAsText.ts` on the page).
  let html: RegExp | "blank" | undefined;
  let inParagraph = false;
  const finish = (fence: NonNullable<typeof open>): void => {
    const source = fence.lines.join("\n");
    if (fence.view && source.trim() !== "") blocks.push({ line: fence.line, source });
  };
  const lines = content.split("\n");
  // The text's last line break ends its last line; it starts no empty one.
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  for (const [index, line] of lines.entries()) {
    const text = line.replace(/\r$/, "");
    const blank = text.trim() === "";
    const indent = /^ */.exec(text)![0].length;
    /** The line with its indent up to `column` taken off, when it is indented that far. */
    const from = (column: number): string => (indent >= column ? text.slice(column) : text);
    if (html !== undefined) {
      if (html === "blank" ? blank : html.test(text)) html = undefined;
      inParagraph = false;
      afterBlank = blank;
      continue;
    }
    if (open !== undefined) {
      // A line less indented than its item ends the item, and the fence with it, even when it looks like a closing one.
      const leavesItsItem = open.base > 0 && !blank && indent < open.base;
      const [, , marker, rest = ""] = leavesItsItem ? [] : (FENCE.exec(from(open.base)) ?? []);
      const closes = marker !== undefined && marker[0] === open.marker[0] && marker.length >= open.marker.length && /^[ \t]*$/.test(rest);
      if (!closes && !leavesItsItem) {
        if (open.view) open.lines.push(text);
        afterBlank = blank;
        continue;
      }
      finish(open);
      open = undefined;
      if (closes) {
        afterBlank = false;
        inParagraph = false;
        continue;
      }
    }
    if (item !== undefined && !blank && indent < item && !afterBlank && inParagraph && HTML_WHOLE_TAG.test(text) && htmlBlockEnd(text, true) === undefined) {
      // A lone tag on a lazy line of an item is HTML of one line in it, and the item ends there (as micromark reads it).
      item = undefined;
      inParagraph = false;
      afterBlank = false;
      continue;
    }
    if (item !== undefined && !blank && indent < item && (afterBlank || !inParagraph || BLOCK_START.test(text.trimStart()) || LIST_ITEM_MARKER.test(text) || htmlBlockEnd(text, true) !== undefined)) {
      item = undefined;
    }
    // A list item's marker: what follows it on the line is the item's first block.
    const listed = THEMATIC_BREAK.test(from(item ?? 0)) ? null : LIST_ITEM_MARKER.exec(from(item ?? 0));
    let base = item ?? 0;
    if (listed !== null) {
      const [whole, , spaces = ""] = listed;
      const markerEnd = (indent >= base ? base : 0) + whole.length - spaces.length;
      // Five spaces or more after the marker are one space and indented code; none means the item starts empty.
      item = markerEnd + (spaces.length === 0 || spaces.length > 4 ? 1 : spaces.length);
      base = item;
      inParagraph = false;
    }
    const seen = listed === null ? from(base) : text.slice(Math.min(base, text.length));
    const inItem = base > 0 && (listed !== null || indent >= base);
    const [, fenceIndent = "", marker, rest = ""] = FENCE.exec(seen) ?? [];
    if (marker !== undefined && !(marker[0] === "`" && rest.includes("`"))) {
      const language = rest.trim().split(/\s/)[0];
      open = {
        marker,
        base: inItem ? base : 0,
        line: index + 1,
        view: language === TASK_VIEW_LANGUAGE && !inItem && indent === 0 && fenceIndent === "",
        lines: [],
      };
      inParagraph = false;
    } else {
      const end = htmlBlockEnd(seen, inParagraph);
      // A block that ends on its first line is over at once; one ending at a blank line runs to the next.
      html = end === undefined || (end !== "blank" && end.test(seen.replace(/^ {0,3}<[!?]?(?:--)?/, ""))) ? undefined : end;
      // Indented four spaces or more, a line is code unless it carries on a paragraph. In a quote, what follows `>` counts.
      const indentedCode: boolean = !inParagraph && /^ {4}/.test(seen);
      const said = seen.replace(/^(?: {0,3}> ?)+/, "");
      inParagraph =
        said.trim() !== "" && end === undefined && !indentedCode && !FENCE.test(said) && !/^ {0,3}(?:#{1,6}(?:[ \t]|$))/.test(said) && !THEMATIC_BREAK.test(said);
    }
    afterBlank = blank;
  }
  // A fence the text never closes runs to its end, as Markdown reads it.
  if (open !== undefined) finish(open);
  return blocks;
}
