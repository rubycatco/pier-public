import { globSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";

import { parseSync } from "oxc-parser";
import { parse, type AtRule, type Declaration, type Node as Node_, type Rule } from "postcss";

import { metric, outsideScale, paints, utility } from "./styleScale.ts";

/**
 * Finds what packages/web/AGENTS.md (Look) rules out (T-1149): a font size, line height or spacing off the scales in
 * styleScale.ts, and a page or component giving a shared control of ui/bits.tsx or ui/kit.tsx a look of its own.
 */
export interface Finding {
  readonly rule: "scale" | "control";
  readonly line: number;
  readonly key: string;
}

/**
 * How ui/bits.tsx and ui/kit.tsx name a shared control's class preset: `…_BUTTON` (also `…_BUTTON_SM`), `…_FIELD`, `…_SELECT`,
 * `MENU_ITEM`, or a function `…Class`. A preset added under such a name is checked at once, and the target branch without it
 * still scans. A call site may add width and placement to a preset, not look.
 */
const PRESET_NAME = /^(?:[A-Z]+_)*(?:BUTTON(?:_[A-Z]+)?|FIELD|SELECT|MENU_ITEM)$|^[a-z]\w*Class$/;
/** Kit components whose control takes its whole look from the page's classes. Those that add them to a preset are found. */
const BARE_CONTROLS: Readonly<Record<string, string>> = { Select: "className", SuggestInput: "className" };
const SHARED_FILES = new Set(["ui/bits.tsx", "ui/kit.tsx"]);
/** The theme may style controls. */
const THEME_FILES = new Set(["pixel/theme.css"]);

/** A shared control as a page uses it: its name in findings, and the classes certain to be on it already. */
interface Control {
  readonly owner: string;
  readonly own: ReadonlySet<string>;
}

export interface Context {
  readonly presets: ReadonlyMap<string, Control>;
  /** Components of the shared files that put a page's classes, in the named attribute, on a control. */
  readonly components: ReadonlyMap<string, Control & { readonly attribute: string }>;
  /** Class names of a page's own put on shared controls. A stylesheet must not give them a look either. */
  readonly hooks: Set<string>;
}

type Node = { readonly type: string; readonly start: number; readonly end: number } & Record<string, unknown>;

const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";

function children(node: Node): Node[] {
  const result: Node[] = [];
  for (const [key, value] of Object.entries(node)) {
    if (key === "type" || key === "start" || key === "end") continue;
    if (Array.isArray(value)) result.push(...value.filter(isNode));
    else if (isNode(value)) result.push(value);
  }
  return result;
}

function walk(node: Node, visit: (node: Node, parent: Node | undefined) => void, parent?: Node) {
  visit(node, parent);
  for (const child of children(node)) walk(child, visit, node);
}

const words = (text: string) => text.split(/\s+/).filter(Boolean);
const contains = (outer: Node, inner: Node) => outer.start <= inner.start && inner.end <= outer.end;
const isString = (node: Node) => (node.type === "Literal" && typeof node.value === "string") || node.type === "TemplateElement";
const textOf = (node: Node) => (node.type === "Literal" ? (node.value as string) : (node.value as { raw: string }).raw);
const isChoice = (node: Node) => node.type === "ConditionalExpression" || node.type === "LogicalExpression";

/** The classes always applied: those outside every choice (`a ? b : c`, `a && b`). */
function fixedWords(node: Node): string[] {
  if (isChoice(node)) return [];
  if (isString(node)) return words(textOf(node));
  return children(node).flatMap(fixedWords);
}

/** The expressions that put class lists together: a template, a choice, a sum, or an array joined. */
function combines(parent: Node, child: Node): boolean {
  switch (parent.type) {
    case "TemplateLiteral":
    case "LogicalExpression":
    case "ParenthesizedExpression":
    case "ArrayExpression":
    case "TSAsExpression":
    case "TSSatisfiesExpression":
    case "TSNonNullExpression":
    case "JSXExpressionContainer":
      return true;
    case "ConditionalExpression":
      return child !== parent.test;
    case "BinaryExpression":
      return parent.operator === "+";
    case "MemberExpression":
      return child === parent.object && (parent.property as Node).name === "join";
    case "CallExpression":
      return parent.callee === child && child.type === "MemberExpression" && (child.property as Node).name === "join";
    default:
      return false;
  }
}

/** An identifier that reads a value, not one that names a binding, an import or a property. */
function isReference(node: Node, parent: Node) {
  if (parent.type === "VariableDeclarator" && parent.id === node) return false;
  if (parent.type === "FunctionDeclaration" && parent.id === node) return false;
  if (parent.type === "Property" && parent.key === node && !parent.shorthand) return false;
  if (parent.type === "MemberExpression" && parent.property === node && !parent.computed) return false;
  return !/^(?:Import|Export)\w*Specifier$/.test(parent.type);
}

function kebabCase(name: string) {
  return name.replace(/[A-Z]/g, (letter) => "-" + letter.toLowerCase());
}

interface Use {
  readonly node: Node;
  readonly control: Control;
}

/** A script parsed, with where each preset is used and the class lists it is put together with. */
function analyze(path: string, source: string, presets: ReadonlyMap<string, Control>) {
  const parsed = parseSync(path, source);
  if (parsed.errors.length) throw new Error(`${path}: ${parsed.errors[0]!.message}`);
  const root = parsed.program as unknown as Node;
  const lineStarts = [0];
  for (let i = source.indexOf("\n"); i !== -1; i = source.indexOf("\n", i + 1)) lineStarts.push(i + 1);
  const line = (offset: number) => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (lineStarts[mid]! <= offset) low = mid;
      else high = mid - 1;
    }
    return low + 1;
  };
  const read = (node: Node) => source.slice(node.start, node.end);

  const parents = new Map<Node, Node>();
  const declarations = new Map<string, Node>();
  const references: Node[] = [];
  const nodes: Node[] = [];
  walk(root, (node, parent) => {
    nodes.push(node);
    if (parent) parents.set(node, parent);
    if (node.type === "VariableDeclarator" && (node.id as Node).type === "Identifier" && node.init) {
      declarations.set((node.id as Node).name as string, node.init as Node);
    }
    if (node.type === "Identifier" && parent && isReference(node, parent)) references.push(node);
  });
  const rootOf = (node: Node) => {
    let top = node;
    for (let parent = parents.get(top); parent && combines(parent, top); parent = parents.get(top)) top = parent;
    return top;
  };
  const chosenWithin = (node: Node, top: Node) => {
    for (let n = node; n !== top; n = parents.get(n)!) if (isChoice(parents.get(n)!)) return true;
    return false;
  };

  const uses: Use[] = [];
  const useAt = (node: Node, control: Control) => {
    const parent = parents.get(node)!;
    uses.push({ node: parent.type === "CallExpression" && parent.callee === node ? parent : node, control });
  };
  for (const node of references) {
    const control = presets.get(node.name as string);
    if (control) useAt(node, control);
  }
  // A local constant built on presets, such as `const INPUT = `${FIELD} w-full`` or `const base = small ? ICON_BUTTON_SM : ICON_BUTTON`,
  // stands for them. Only the classes they share are certain to be on it.
  const aliases = new Map<string, Control>();
  for (const use of uses) {
    const top = rootOf(use.node);
    const declarator = parents.get(top);
    if (declarator?.type !== "VariableDeclarator" || declarator.init !== top) continue;
    const name = (declarator.id as Node).name as string;
    if (aliases.has(name)) continue;
    const inside = uses.filter((u) => contains(top, u.node));
    const certain = inside.length === 1 && !chosenWithin(inside[0]!.node, top);
    const sets = inside.map((u) => u.control.own);
    const own = new Set(certain ? sets[0] : [...sets[0]!].filter((word) => sets.every((set) => set.has(word))));
    for (const word of fixedWords(top)) own.add(word);
    aliases.set(name, { owner: [...new Set(inside.map((u) => u.control.owner))].join("/"), own });
  }
  for (const node of references) {
    const control = aliases.get(node.name as string);
    if (control) useAt(node, control);
  }

  /** Strings put together with `use`, leaving out the other branch of a choice it is in. */
  function gather(node: Node, use: Node | undefined, out: Node[], seen: ReadonlySet<string> = new Set()) {
    if (isString(node)) out.push(node);
    else if (node.type === "Identifier") {
      const name = node.name as string;
      const init = /^[A-Z][A-Z\d_]*$/.test(name) ? declarations.get(name) : undefined;
      if (init && !presets.has(name) && !aliases.has(name) && !seen.has(name)) gather(init, use, out, new Set([...seen, name]));
    } else if (node.type === "ConditionalExpression") {
      const branch = [node.consequent as Node, node.alternate as Node].find((b) => use && contains(b, use));
      for (const b of branch ? [branch] : [node.consequent as Node, node.alternate as Node]) gather(b, use, out, seen);
    } else {
      for (const child of children(node)) if (combines(node, child)) gather(child, use, out, seen);
    }
  }

  return { root, nodes, references, uses, line, read, rootOf, gather };
}

/** Read the presets, and the components that put a page's classes on one, from the shared controls. */
export function controlContext(read: (path: string) => string): Context {
  const presets = new Map<string, Control>();
  const sources = [...SHARED_FILES].map((path) => ({ path, source: read(path) }));
  for (const { path, source } of sources) {
    walk(analyze(path, source, new Map()).root, (node) => {
      const named = node.type === "VariableDeclarator" ? [node.id, node.init] : node.type === "FunctionDeclaration" ? [node.id, node.body] : [];
      const [id, body] = named as [Node | undefined, Node | undefined];
      const name = id?.name as string | undefined;
      if (name && body && PRESET_NAME.test(name)) presets.set(name, { owner: name, own: new Set(fixedWords(body)) });
    });
  }

  const components = new Map<string, Control & { attribute: string }>();
  for (const [tag, attribute] of Object.entries(BARE_CONTROLS)) components.set(tag, { owner: tag, own: new Set(), attribute });
  for (const { path, source } of sources) {
    const file = analyze(path, source, presets);
    for (const node of file.nodes) {
      const name = (node.id as Node | null | undefined)?.name as string | undefined;
      if (node.type !== "FunctionDeclaration" || !name || !/^[A-Z]/.test(name)) continue;
      for (const use of file.uses.filter((u) => contains(node, u.node))) {
        const top = file.rootOf(use.node);
        const prop = file.references.find((r) => contains(top, r) && /^(?:className|\w+ClassName)$/.test(r.name as string));
        if (prop) components.set(name, { owner: name, own: new Set([...use.control.own, ...fixedWords(top)]), attribute: prop.name as string });
      }
    }
  }
  return { presets, components, hooks: new Set() };
}

const controlTag = /(?:^|[(,\s])(?:button|input|textarea|select|option)(?![\w-])/i;
const controlAttribute = /\[\s*(?:role\s*=\s*["']?(?:button|textbox|combobox|menuitem|switch|checkbox|radio|tab)\b|aria-pressed\b|data-(?:later-menu|waiting-option|request-option)\b)/i;

/** The compound a selector styles: what follows its last combinator, with its pseudo-classes and pseudo-elements. */
function subject(selector: string) {
  let depth = 0;
  let start = 0;
  for (let i = 0; i < selector.length; i++) {
    const c = selector[i]!;
    if (c === "(" || c === "[") depth++;
    else if (c === ")" || c === "]") depth--;
    else if (depth === 0 && " >+~".includes(c)) start = i + 1;
  }
  return selector.slice(start);
}

/** The selectors in a list that style a control itself, by its tag, role or state, or by a class put on a shared one. */
function controlSelectors(candidates: readonly string[], hooks: ReadonlySet<string>) {
  return candidates.filter((selector) => {
    // A parent selected by :has(button) does not itself style the button.
    const target = subject(selector.trim()).replace(/:(?:has|not)\((?:[^()]|\([^()]*\))*\)/g, "");
    return controlTag.test(target) || controlAttribute.test(target) || [...target.matchAll(/\.([\w-]+)/g)].some((m) => hooks.has(m[1]!));
  });
}

/** Off-scale classes in a list, and arbitrary variants that reach into controls (`[&>button]:px-1`). */
function scaleAndVariants(text: string, line: number, findings: Finding[]) {
  for (const row of text.split("\n")) {
    for (const word of words(row)) {
      if (!word.includes("-") && !word.includes("[")) continue;
      const result = utility(word);
      if (result.offScale) findings.push({ rule: "scale", line, key: word });
      const variants = [...word.matchAll(/\[(&[^\]]*)\]/g)].map((m) => m[1]!.replaceAll("_", " "));
      if (result.paints && controlSelectors(variants, new Set()).length) findings.push({ rule: "control", line, key: word });
    }
    line++;
  }
}

/** Scan literals even in shared class constants. Track which classes a page puts on a preset or a kit control. */
export function component(path: string, source: string, context: Context): Finding[] {
  const findings: Finding[] = [];
  const file = analyze(path, source, context.presets);
  const { line, read } = file;
  for (const node of file.nodes) if (isString(node)) scaleAndVariants(textOf(node), line(node.start), findings);

  /** The classes in `from`, put together with `use`, that change the look of `control`; other class names become hooks. */
  const overrides = (use: Node | undefined, from: Node, control: Control, changed: Set<string>) => {
    const strings: Node[] = [];
    file.gather(from, use, strings);
    for (const word of strings.flatMap((s) => words(textOf(s)))) {
      if (control.own.has(word)) continue;
      const result = utility(word);
      if (result.paints) changed.add(word);
      else if (!result.css && /^[a-z][\w-]*$/.test(word)) context.hooks.add(word);
    }
  };
  // One finding per class, so that taking one out of an override counts as a removal.
  const report = (at: Node, owners: Iterable<string>, changed: ReadonlySet<string>) => {
    const owner = [...new Set(owners)].join("/");
    for (const word of changed) findings.push({ rule: "control", line: line(at.start), key: `${owner} + ${word}` });
  };
  const elements = file.nodes.filter((node) => node.type === "JSXOpeningElement");
  const attributeOf = (element: Node, name: string) =>
    (element.attributes as Node[]).find((a) => a.type === "JSXAttribute" && read(a.name as Node) === name);

  if (!SHARED_FILES.has(path)) {
    // One finding for each class list, even when it picks one of two presets.
    const lists = new Map<Node, { at: Node; owners: string[]; changed: Set<string> }>();
    for (const use of file.uses) {
      const top = file.rootOf(use.node);
      const list = lists.get(top) ?? { at: use.node, owners: [], changed: new Set<string>() };
      lists.set(top, list);
      list.owners.push(use.control.owner);
      overrides(use.node, top, use.control, list.changed);
    }
    for (const { at, owners, changed } of lists.values()) report(at, owners, changed);

    for (const element of elements) {
      const kit = context.components.get(read(element.name as Node));
      const classes = attributeOf(element, kit?.attribute ?? "className");
      const preset = classes && file.uses.find((use) => contains(classes, use.node));
      if (kit && classes?.value && !preset) {
        const changed = new Set<string>();
        overrides(undefined, classes.value as Node, kit, changed);
        report(element, [kit.owner], changed);
      }
      const style = attributeOf(element, "style");
      const object = (style?.value as Node | null | undefined)?.expression as Node | undefined;
      if (!preset || object?.type !== "ObjectExpression") continue;
      for (const property of object.properties as Node[]) {
        if (property.type !== "Property") continue;
        const prop = kebabCase(read(property.key as Node).replace(/^["']|["']$/g, ""));
        if (paints(prop)) {
          findings.push({ rule: "control", line: line(property.start), key: `${preset.control.owner} + style ${prop}: ${read(property.value as Node)}` });
        }
      }
    }
  }

  for (const property of file.nodes.filter((node) => node.type === "Property")) {
    const prop = kebabCase(read(property.key as Node).replace(/^["']|["']$/g, ""));
    if (!metric.test(prop)) continue;
    const value = property.value as Node;
    const raw = read(value);
    const inline = elements.some((element) => {
      const style = attributeOf(element, "style");
      return style !== undefined && contains(style, value);
    });
    // A "gap" also describes missing activity in the data model.
    if (!inline && !/^["'`]?[-.\d]/.test(raw)) continue;
    const css = /^-?[\d.]+$/.test(raw) && prop !== "line-height" ? raw + "px" : raw.replace(/^["'`]|["'`]$/g, "");
    if (outsideScale(prop, css)) findings.push({ rule: "scale", line: line(value.start), key: `${prop}: ${raw}` });
  }
  return findings;
}

/** The full selectors a declaration or at-rule applies to, with nesting resolved. */
function selectors(node: Declaration | AtRule | Rule): string[] {
  let parent = node.parent;
  while (parent && parent.type === "atrule") parent = parent.parent;
  const outer = parent?.type === "rule" ? selectors(parent as Rule) : [];
  if (node.type !== "rule") return outer;
  const own = node.selectors.map((s) => s.replace(/\s+/g, " ").trim());
  if (!outer.length) return own;
  return outer.flatMap((p) => own.map((s) => (s.includes("&") ? s.replaceAll("&", p) : `${p} ${s}`)));
}

function atRule(node: Declaration) {
  for (let parent: Node_ | undefined = node.parent; parent; parent = parent.parent) {
    if (parent.type === "atrule") return `@${(parent as AtRule).name} ${(parent as AtRule).params}`.trim();
  }
  return "";
}

export function stylesheet(path: string, source: string, context: Context): Finding[] {
  const findings: Finding[] = [];
  const css = parse(source, { from: path });
  const checkControls = !THEME_FILES.has(path);
  css.walkDecls((decl) => {
    const prop = decl.prop.toLowerCase();
    const line = decl.source!.start!.line;
    const value = decl.value.replace(/\s+/g, " ");
    const written = `${prop}: ${value}${decl.important ? " !important" : ""}`;
    const rules = selectors(decl);
    if (outsideScale(prop, value)) findings.push({ rule: "scale", line, key: `${rules.join(", ") || atRule(decl)} { ${written} }` });
    if (!checkControls || !paints(prop)) return;
    const targets = controlSelectors(rules, context.hooks);
    if (targets.length) findings.push({ rule: "control", line, key: `${targets.join(", ")} { ${written} }` });
  });
  css.walkAtRules("apply", (rule) => {
    const line = rule.source!.start!.line;
    scaleAndVariants(rule.params, line, findings);
    const targets = checkControls ? controlSelectors(selectors(rule), context.hooks) : [];
    const painted = words(rule.params).filter((word) => utility(word).paints);
    for (const word of targets.length ? painted : []) findings.push({ rule: "control", line, key: `${targets.join(", ")} { @apply ${word} }` });
  });
  return findings;
}

/** Scan the web page's sources under `root` (packages/web/src): scripts first, for the classes put on controls. */
export function scan(root: string): Map<string, Finding[]> {
  const read = (path: string) => readFileSync(join(root, path), "utf8");
  const shared = controlContext(read);
  const result = new Map<string, Finding[]>();
  const files = (pattern: string) => globSync(pattern, { cwd: root, exclude: ["**/*.test.*"] }).map((f) => f.split(sep).join("/")).toSorted();
  for (const path of files("**/*.{ts,tsx,js,jsx}")) result.set(path, component(path, read(path), shared));
  for (const path of files("**/*.css")) result.set(path, stylesheet(path, read(path), shared));
  return result;
}
