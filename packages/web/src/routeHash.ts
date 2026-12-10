/**
 * Pure fragment-hash builders and target parsers shared by `routes.ts` and
 * DOM-free Markdown reference parsing (`messages/pierRefs.ts`).
 */

const PREFIX_BY_SIGIL = { "#": "c", "@": "dm" } as const;

export function splitHashQuery(hash: string): { readonly path: string; readonly query: string } {
  const at = hash.indexOf("?");
  return at === -1 ? { path: hash, query: "" } : { path: hash.slice(0, at), query: hash.slice(at + 1) };
}

/** The fragment of a Doc's page (`ref` is like `D-12`), optionally scrolled to `section`. */
export function hashForDoc(ref: string, section?: string): string {
  const base = `#/d/${ref.toUpperCase()}`;
  const clean = section?.trim();
  if (clean === undefined || clean === "") return base;
  return `${base}?${new URLSearchParams({ section: clean }).toString()}`;
}

/** The fragment for a conversation target such as `#general`, `@keel` or a conversation id. */
export function hashForTarget(target: string): string {
  const sigil = target[0];
  if (sigil === "#" || sigil === "@") return `#/${PREFIX_BY_SIGIL[sigil]}/${encodeURIComponent(target.slice(1))}`;
  return `#/t/${encodeURIComponent(target)}`;
}

/** The conversation target a fragment names, or undefined when it names none. */
export function targetFromHash(hash: string): string | undefined {
  const { path } = splitHashQuery(hash);
  const [, kind, encoded] = /^#\/(c|dm|t)\/(.+)$/.exec(path) ?? [];
  if (kind === undefined || encoded === undefined) return undefined;
  let name: string;
  try {
    name = decodeURIComponent(encoded);
  } catch {
    return undefined;
  }
  return kind === "c" ? `#${name}` : kind === "dm" ? `@${name}` : name;
}
