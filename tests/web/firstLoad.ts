// How much a page downloads before it draws a channel, in this checkout and where the change goes onto (T-1603).
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { parseEntryScriptsFromHtml } from "../../packages/web/src/pwa/webBundle.ts";
import { git } from "../targetBranch.ts";

const run = promisify(execFile);

/** What the built page is made from. */
const WEB_SOURCES = ["packages/web", "packages/design", "packages/editor", "packages/shared", "package.json", "pnpm-lock.yaml", "pnpm-workspace.yaml", "tsconfig.base.json", ":(exclude)*.md", ":(exclude)*.test.ts"];

const sizesOf = async (distDir: string, paths: readonly string[]) => {
  let bytes = 0;
  let brotliBytes = 0;
  for (const path of paths) {
    bytes += (await stat(join(distDir, path))).size;
    brotliBytes += (await stat(join(distDir, `${path}.br`))).size;
  }
  return { bytes, brotliBytes };
};

export async function measureFirstLoad(distDir: string) {
  const { entryScript, preloadedScripts, stylesheets } = parseEntryScriptsFromHtml(await readFile(join(distDir, "index.html"), "utf8"));
  const scripts = ["/appearance.js", entryScript, ...preloadedScripts];
  return { entryScript, preloadedScripts, scripts, js: await sizesOf(distDir, scripts), css: await sizesOf(distDir, stylesheets) };
}

/** Whether the page is built from other files than at `commit`. */
export const webChangedSince = (commit: string): boolean => git("diff", "--name-only", commit, "--", ...WEB_SOURCES) !== "";

/** Builds the page as it is at `commit`, with that commit's own dependencies, and measures it. */
export async function firstLoadAt(commit: string) {
  const dir = await mkdtemp(join(tmpdir(), "pier-web-base-"));
  try {
    git("archive", "--output", join(dir, "base.tar"), commit);
    await run("tar", ["-xf", "base.tar"], { cwd: dir });
    await run("pnpm", ["install", "--frozen-lockfile", "--prefer-offline", "--ignore-scripts", "--filter", "@pier/web..."], { cwd: dir });
    const web = join(dir, "packages/web");
    // The same stamp as build.ts: it is part of every chunk.
    const env = { ...process.env, NODE_ENV: "production", PIER_BUILD_STAMP: "pwa-v1" };
    await run(join(web, "node_modules/.bin/vite"), ["build", "--outDir", join(dir, "dist"), "--logLevel", "error"], { cwd: web, env });
    return await measureFirstLoad(join(dir, "dist"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
