/**
 * A number for how each kind of kept list looks (T-2117), worked out from the protocol's types when the page is built.
 * What this browser kept under another number was written by a page that knew other fields, so it is not drawn. Taken
 * from the types and not from the release, so an update that leaves a list alone keeps what is there. Comments and the
 * order of declarations do not count; a field anywhere inside a type does.
 *
 * Runs only in `vite.config.ts` and in tests.
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

import { parseSync } from "vite";

/** The protocol types each kind of kept list is made of. */
const ROOTS = {
  inbox: ["InboxResponse"],
  tasks: ["TasksResponse"],
  channels: ["ChannelsResponse"],
  actors: ["ActorsResponse"],
  timeline: ["ReadMessagesResponse"],
} as const;

export type KeptKind = keyof typeof ROOTS;
export type KeptShapes = Readonly<Record<KeptKind, string>>;

const POSITIONS = new Set(["start", "end", "range", "loc", "raw"]);

/** The tree without where each part stands in the file. */
function bare(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(bare);
  if (typeof node === "bigint") return String(node);
  if (node === null || typeof node !== "object") return node;
  return Object.fromEntries(Object.entries(node).filter(([key]) => !POSITIONS.has(key)).map(([key, value]) => [key, bare(value)]));
}

function namesIn(node: unknown, found = new Set<string>()): Set<string> {
  if (Array.isArray(node)) for (const each of node) namesIn(each, found);
  else if (node !== null && typeof node === "object") {
    if ("type" in node && node.type === "Identifier" && "name" in node) found.add(String(node.name));
    for (const value of Object.values(node)) namesIn(value, found);
  }
  return found;
}

interface Declared {
  readonly type: string;
  readonly id?: { readonly name: string };
  readonly declarations?: readonly { readonly id: { readonly name?: string } }[];
}

/** Every type a source file declares, and every constant: `(typeof STATUSES)[number]` is a type made from one. */
function* declaredIn(source: string): Generator<readonly [string, unknown]> {
  for (const statement of parseSync("protocol.ts", source).program.body) {
    const declared = (statement.type === "ExportNamedDeclaration" ? statement.declaration : statement) as Declared | null;
    if (declared === null) continue;
    if (declared.type === "TSInterfaceDeclaration" || declared.type === "TSTypeAliasDeclaration") yield [declared.id!.name, bare(declared)];
    for (const each of declared.declarations ?? []) if (each.id.name !== undefined) yield [each.id.name, bare(each)];
  }
}

export function keptShapes(sources: readonly string[]): KeptShapes {
  const declared = new Map<string, unknown[]>();
  for (const source of sources) {
    for (const [name, tree] of declaredIn(source)) declared.set(name, [...(declared.get(name) ?? []), tree]);
  }
  const shapeOf = (roots: readonly string[]): string => {
    const reached = new Map<string, string>();
    const next = [...roots];
    for (let name = next.pop(); name !== undefined; name = next.pop()) {
      const trees = declared.get(name);
      if (trees === undefined) {
        if (roots.includes(name)) throw new Error(`The protocol has no type ${name}, which src/kept/shapes.ts follows.`);
        continue;
      }
      if (reached.has(name)) continue;
      reached.set(name, trees.map((tree) => JSON.stringify(tree)).toSorted().join());
      next.push(...namesIn(trees));
    }
    const all = [...reached].toSorted(([a], [b]) => (a < b ? -1 : 1));
    return createHash("sha256").update(JSON.stringify(all)).digest("hex").slice(0, 10);
  };
  return Object.fromEntries(Object.entries(ROOTS).map(([kind, roots]) => [kind, shapeOf(roots)])) as Record<KeptKind, string>;
}

/** The numbers for the protocol in this checkout, whose web package is at `webRoot`. */
export function readKeptShapes(webRoot: string): KeptShapes {
  const dir = resolve(webRoot, "../shared/src/protocol");
  const files = readdirSync(dir).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts")).toSorted();
  return keptShapes(files.map((name) => readFileSync(resolve(dir, name), "utf8")));
}
