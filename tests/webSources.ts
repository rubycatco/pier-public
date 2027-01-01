import { existsSync, globSync, readFileSync } from "node:fs";
import { join, sep } from "node:path";

/**
 * Where the web page's sources are: the page itself, and two packages of their own, the shared controls with their
 * samples (T-1974) and the editor of a Doc (T-2652). A check of the page's look reads them all. It names a file of the
 * page from its `src/`, such as `ui/Board.tsx`, and the others `design/bits.tsx`, `samples/controlSamples.tsx` and
 * `editor/LiveEditor.tsx`. The public page of the controls (`packages/design/site`) is not among them: it is a poster, with larger type and spacing than a page of Pier may have.
 */
export const WEB_SRC = "packages/web/src";
export const DESIGN_SRC = "packages/design/src";
export const EDITOR_SRC = "packages/editor/src";
/** What each name starts with, and where such a file is. The page's own names have nothing in front, so it comes last. */
const ROOTS: readonly (readonly [prefix: string, root: string])[] = [
  ["design/", DESIGN_SRC], ["samples/", "packages/design/samples"], ["editor/", EDITOR_SRC], ["", WEB_SRC],
];

/** The path in the repository of a file by the name the checks use. */
export function repoPathOf(name: string): string {
  const [prefix, root] = ROOTS.find(([start]) => name.startsWith(start))!;
  return `${root}/${name.slice(prefix.length)}`;
}

/** The name the checks use for a file, or `undefined` for one that is no source of the page. */
export function nameOf(repoPath: string): string | undefined {
  const [prefix, root] = ROOTS.find(([, each]) => repoPath.startsWith(`${each}/`)) ?? [];
  return root === undefined ? undefined : prefix + repoPath.slice(root.length + 1);
}

/** The names of the sources that match, tests left out. `repo` is a checkout, also one from before the package. */
export function webSources(repo: string, pattern: string): string[] {
  return ROOTS.filter(([, root]) => existsSync(join(repo, root))).flatMap(([prefix, root]) =>
    globSync(pattern, { cwd: join(repo, root), exclude: ["**/*.test.*"] }).map((file) => prefix + file.split(sep).join("/")),
  ).toSorted();
}

export const readWebSource = (repo: string, name: string): string => readFileSync(join(repo, repoPathOf(name)), "utf8");
