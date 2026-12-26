/**
 * The public page of Pier's design (packages/design/site, T-1974) builds, works at any address, and takes from Pier's
 * own page only the painters of its sky and harbor and the choice between light and dark. Anything else would bring
 * Pier's pages along, such as the Markdown of a message or the icons of other companies.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { expect, it } from "vitest";

const repo = join(import.meta.dirname, "..");
const FROM_PIER = /^(?:appearance|windowSky|ui\/useRepaint|pixel\/\w+)\.ts$|^pixel\/harbor-sprites\.webp$/;

it("builds the public page from the package and Pier's skies alone", { timeout: 60_000 }, async () => {
  const out = await mkdtemp(join(tmpdir(), "pier-design-page-"));
  try {
    await promisify(execFile)("pnpm", ["--filter", "@pier/design", "exec", "vite", "build", "site", "--outDir", out, "--emptyOutDir", "--sourcemap", "--logLevel", "error"], { cwd: repo });
    const html = await readFile(join(out, "index.html"), "utf8");
    expect([...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((m) => m[1]!).filter((address) => !address.startsWith("./assets/"))).toEqual([]);

    const maps = (await readdir(join(out, "assets"))).filter((file) => file.endsWith(".js.map"));
    const sources = (await Promise.all(maps.map(async (file) => (JSON.parse(await readFile(join(out, "assets", file), "utf8")) as { sources: string[] }).sources))).flat();
    expect(sources.some((path) => path.endsWith("packages/design/samples/controlSamples.tsx"))).toBe(true);
    const pier = sources.flatMap((path) => path.split("/packages/web/src/")[1] ?? []);
    expect(pier).toContain("pixel/pageSky.ts");
    expect(pier.filter((path) => !FROM_PIER.test(path)), "Take what the page needs from the package, or name it in site/src/pier.ts and here").toEqual([]);
  } finally {
    await rm(out, { recursive: true, force: true });
  }
});
