import { existsSync } from "node:fs";
import { join } from "node:path";

import { parseSync } from "oxc-parser";
import { parse, type AtRule, type Declaration, type Node as Node_, type Rule } from "postcss";

import { metric, outsideScale, paints, utility } from "./styleScale.ts";
import { readWebSource, repoPathOf, webSources } from "./webSources.ts";

/**
 * Finds what packages/web/AGENTS.md (Look) rules out (T-1149): a font size, line height or spacing off the scales in
 * styleScale.ts, overriding a shared control, or styling a native control outside the kit.
 */
export interface Finding {
  readonly rule: "scale" | "control" | "kit";
  readonly line: number;
  readonly key: string;
  /** In a stylesheet, the selectors and the conditions around it, which the key of a Tailwind class does not have. */
  readonly where?: string;
}

/**
 * How bits.tsx, kit.tsx and kitSelect.tsx of packages/design name a shared control's class preset: `…_BUTTON` (also `…_BUTTON_SM`), `…_FIELD`, `…_SELECT`,
 * `MENU_ITEM`, or a function `…Class`. A preset added under such a name is checked at once, and the target branch without it
 * still scans. A call site may add width and placement to a preset, not look.
 */
const PRESET_NAME = /^(?:[A-Z][A-Z\d]*_)*(?:BUTTON(?:_SM)?|FIELD|SELECT|MENU_ITEM)$|^[a-z]\w*Class$/;
/** Kit components whose control takes its whole look from the page's classes. Those that add them to a preset are found. */
const BARE_CONTROLS: Readonly<Record<string, string>> = { Select: "className", SuggestInput: "className" };
/** The last three are where the controls were before the package, in the target branch of the change that moves them (T-1974). */
const SHARED_FILES = new Set(["design/bits.tsx", "design/brand.tsx", "design/charts.tsx", "design/kit.tsx", "design/kitSelect.tsx", "ui/bits.tsx", "ui/kit.tsx", "ui/kitSelect.tsx"]);
/** The theme may style controls. */
const THEME_FILES = new Set(["design/theme.css", "design/brand.css", "pixel/theme.css"]);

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
  /** Keep the classes of each native control together so a button's `selected` doesn't make `.row.selected` a button. */
  readonly nativeHooks: {
    readonly path: string;
    readonly line: number;
    readonly control: string;
    readonly classes: ReadonlySet<string>;
    readonly styled: Set<string>;
  }[];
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
      return child === parent.object && /^(?:join|filter)$/.test((parent.property as Node).name as string);
    case "CallExpression":
      if (parent.callee === child) return child.type === "MemberExpression" && /^(?:join|filter)$/.test((child.property as Node).name as string);
      return /^(?:clsx|cn|classNames)$/.test((parent.callee as Node).name as string);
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
  const declarations = new Map<Node, Map<string, Node>>();
  const references: Node[] = [];
  const nodes: Node[] = [];
  walk(root, (node, parent) => {
    nodes.push(node);
    if (parent) parents.set(node, parent);
    if (node.type === "VariableDeclarator" && (node.id as Node).type === "Identifier" && node.init) {
      let scope = parent!;
      while (scope.type !== "BlockStatement" && scope !== root) scope = parents.get(scope)!;
      const locals = declarations.get(scope) ?? new Map<string, Node>();
      locals.set((node.id as Node).name as string, node.init as Node);
      declarations.set(scope, locals);
    }
    if (node.type === "Identifier" && parent && isReference(node, parent)) references.push(node);
  });
  // Pages often give unrelated class lists the same local name in different components.
  const initializer = (id: Node) => {
    for (let scope = parents.get(id); scope; scope = parents.get(scope)) {
      const init = declarations.get(scope)?.get(id.name as string);
      if (init) return init;
    }
    return undefined;
  };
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
  const aliases = new Map<Node, Control>();
  for (const use of uses) {
    const top = rootOf(use.node);
    const declarator = parents.get(top);
    if (declarator?.type !== "VariableDeclarator" || declarator.init !== top) continue;
    if (aliases.has(top)) continue;
    const inside = uses.filter((u) => contains(top, u.node));
    const certain = inside.length === 1 && !chosenWithin(inside[0]!.node, top);
    const sets = inside.map((u) => u.control.own);
    const own = new Set(certain ? sets[0] : [...sets[0]!].filter((word) => sets.every((set) => set.has(word))));
    for (const word of fixedWords(top)) own.add(word);
    aliases.set(top, { owner: [...new Set(inside.map((u) => u.control.owner))].join("/"), own });
  }
  for (const node of references) {
    const init = initializer(node);
    const control = init && aliases.get(init);
    if (control) useAt(node, control);
  }

  /** Follow local class lists and style objects, leaving out the other branch of a choice that contains `use`. */
  function gather(node: Node, use: Node | undefined, take: (value: Node) => boolean, seen: ReadonlySet<Node> = new Set()): Node[] {
    if (take(node)) return [node];
    if (node.type === "Identifier") {
      const init = initializer(node);
      // Overrides on an alias are counted at its definition. For a native control also check its other branches.
      if (!init || (use && aliases.has(init)) || seen.has(init)) return [];
      return gather(init, use, take, new Set([...seen, init]));
    }
    if (node.type === "ConditionalExpression") {
      const branch = [node.consequent as Node, node.alternate as Node].find((b) => use && contains(b, use));
      if (branch) return gather(branch, use, take, seen);
    }
    return children(node)
      .filter((child) => node.type === "ObjectExpression" || node.type === "SpreadElement" || combines(node, child))
      .flatMap((child) => gather(child, use, take, seen));
  }

  const classes = (node: Node, use?: Node) => gather(node, use, isString);
  const properties = (node: Node) => gather(node, undefined, (value) => value.type === "Property");
  return { root, nodes, references, uses, line, read, rootOf, classes, properties };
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
  return { presets, components, hooks: new Set(), nativeHooks: [] };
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

// A parent selected by :has(button) does not itself style the button.
function controlTarget(selector: string) {
  return subject(selector.trim()).replace(/:(?:has|not)\((?:[^()]|\([^()]*\))*\)/g, "");
}

/** The selectors in a list that style a control itself, by its tag, role or state, or by a class put on a shared one. */
function controlSelectors(candidates: readonly string[], hooks: ReadonlySet<string>) {
  return candidates.filter((selector) => {
    const target = controlTarget(selector);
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

  // A choice can apply a preset in just one branch. Remember the literals the override check actually covered.
  const covered = new Set<Node>();
  /** The classes in `from`, put together with `use`, that change the look of `control`; other class names become hooks. */
  const overrides = (use: Node | undefined, from: Node, control: Control, changed: Set<string>) => {
    const strings = file.classes(from, use);
    // An independent constant can also be used on a bare button elsewhere.
    for (const s of strings) if (contains(from, s)) covered.add(s);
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

  function nativeControl(element: Node) {
    const tag = read(element.name as Node);
    if (/^(?:button|input|textarea|select)$/.test(tag)) return `<${tag}>`;
    const value = attributeOf(element, "role")?.value as Node | undefined;
    const role = value?.type === "JSXExpressionContainer" ? value.expression as Node : value;
    if (role && isString(role) && /^(?:button|textbox|combobox)$/.test(textOf(role))) return `[role=${textOf(role)}]`;
    return undefined;
  }

  // Keep a control's appearance together so that a file can't pool the classes of two old controls into a new one.
  function nativeClasses(control: string, attribute: Node) {
    const appearance = new Set<string>();
    const classes = new Set<string>();
    for (const str of file.classes(attribute.value as Node)) {
      if (covered.has(str)) continue;
      for (const word of words(textOf(str))) {
        const result = utility(word);
        if (result.paints) appearance.add(word);
        if (/^[a-z][\w-]*$/.test(word)) classes.add(word);
      }
    }
    const at = line(attribute.start);
    if (classes.size) context.nativeHooks.push({ path, line: at, control, classes, styled: new Set() });
    if (appearance.size) findings.push({ rule: "kit", line: at, key: `${control} ${[...appearance].toSorted().join(" ")}` });
  }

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
      const native = nativeControl(element);
      if (native && classes?.value) nativeClasses(native, classes);
      if (kit && classes?.value && !preset) {
        const changed = new Set<string>();
        overrides(undefined, classes.value as Node, kit, changed);
        report(element, [kit.owner], changed);
      }
      const style = attributeOf(element, "style");
      if (!style?.value || !(native || preset)) continue;
      for (const property of file.properties(style.value as Node)) {
        const prop = kebabCase(read(property.key as Node).replace(/^["']|["']$/g, ""));
        if (paints(prop)) {
          const pair = `style ${prop}: ${read(property.value as Node)}`;
          if (preset) findings.push({ rule: "control", line: line(property.start), key: `${preset.control.owner} + ${pair}` });
          else findings.push({ rule: "kit", line: line(style.start), key: `${native} ${pair}` });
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

/** Where in a stylesheet a declaration or `@apply` stands: the conditions around it, from the outside in, and its selectors. */
function whereOf(node: Declaration | AtRule): string {
  const conditions: string[] = [];
  for (let parent: Node_ | undefined = node.parent; parent; parent = parent.parent) {
    if (parent.type === "atrule") conditions.unshift(`@${(parent as AtRule).name} ${(parent as AtRule).params}`.replace(/\s+/g, " ").trim());
  }
  return [...conditions, selectors(node).join(", ")].join(" ");
}

export function stylesheet(path: string, source: string, context: Context): Finding[] {
  const all: Finding[] = [];
  let findings: Finding[] = [];
  /** Keeps what was found at a node, with where that is. */
  const keep = (node: Declaration | AtRule) => {
    if (findings.length > 0) all.push(...findings.map((each) => ({ ...each, where: whereOf(node) })));
    findings = [];
  };
  const css = parse(source, { from: path });
  const checkControls = !THEME_FILES.has(path);
  function report(node: Declaration | AtRule, written: string) {
    const rules = selectors(node);
    const line = node.source!.start!.line;
    const targets = controlSelectors(rules, context.hooks);
    if (targets.length) findings.push({ rule: "control", line, key: `${targets.join(", ")} { ${written} }` });
    for (const selector of rules) {
      const target = controlTarget(selector);
      const names = [...target.matchAll(/\.([\w-]+)/g)].map((m) => m[1]!);
      // A common utility such as .truncate in an unrelated selector is not a page's control class.
      if (!names.some((name) => !utility(name).css)) continue;
      const tag = /^[a-z][\w-]*/i.exec(target)?.[0];
      const uses = context.nativeHooks.filter((use) => (!tag || use.control === `<${tag}>`) && names.every((name) => use.classes.has(name)));
      if (!uses.length) continue;
      for (const use of uses) use.styled.add(names.join("."));
      if (!targets.includes(selector)) findings.push({ rule: "kit", line, key: `${selector} { ${written} }` });
    }
  }
  css.walkDecls((decl) => {
    const prop = decl.prop.toLowerCase();
    const line = decl.source!.start!.line;
    const value = decl.value.replace(/\s+/g, " ");
    const written = `${prop}: ${value}${decl.important ? " !important" : ""}`;
    if (outsideScale(prop, value)) findings.push({ rule: "scale", line, key: `${selectors(decl).join(", ") || atRule(decl)} { ${written} }` });
    if (checkControls && paints(prop)) report(decl, written);
    keep(decl);
  });
  css.walkAtRules("apply", (rule) => {
    const line = rule.source!.start!.line;
    scaleAndVariants(rule.params, line, findings);
    if (checkControls) for (const word of words(rule.params)) if (utility(word).paints) report(rule, `@apply ${word}`);
    keep(rule);
  });
  return all;
}

/** The shared controls of the checkout `repo`. A tree from before or after a shared file was there has no such file. */
export const sharedControls = (repo: string): Context =>
  controlContext((path) => (existsSync(join(repo, repoPathOf(path))) ? readWebSource(repo, path) : ""));

/** Scan the web page's sources in the checkout `repo` (webSources.ts): scripts first, for the classes put on controls. */
export function scan(repo: string): Map<string, Finding[]> {
  const shared = sharedControls(repo);
  const result = new Map<string, Finding[]>();
  for (const path of webSources(repo, "**/*.{ts,tsx,js,jsx}")) result.set(path, component(path, readWebSource(repo, path), shared));
  for (const path of webSources(repo, "**/*.css")) result.set(path, stylesheet(path, readWebSource(repo, path), shared));
  // Also count the JSX uses. A second button taking its look from an existing CSS rule changes no stylesheet.
  for (const { path, line, control, styled } of shared.nativeHooks) {
    for (const name of styled) result.get(path)!.push({ rule: "kit", line, key: `${control} .${name}` });
  }
  return result;
}
