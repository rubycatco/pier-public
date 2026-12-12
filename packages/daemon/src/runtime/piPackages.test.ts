import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import { findPiPackage } from "./piPackages.ts";

const run = promisify(execFile);
const scratches: string[] = [];

afterEach(async () => {
  await Promise.all(scratches.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function write(file: string, text: string): Promise<void> {
  await mkdir(join(file, ".."), { recursive: true });
  await writeFile(file, text);
}

/** An npm global prefix with pi at `version`, laid out as `npm install --global` does: its dependencies nested inside it. */
async function npmPrefix(version: string): Promise<{ root: string; bin: string; manifest: string }> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pier-pi-")));
  scratches.push(root);
  const pi = join(root, "lib", "node_modules", "@earendil-works", "pi-coding-agent");
  await write(join(pi, "package.json"), JSON.stringify({ name: "@earendil-works/pi-coding-agent", version, type: "module", exports: { ".": "./index.js" } }));
  await write(join(pi, "index.js"), `export const from = "pi ${version}";\n`);
  await write(join(pi, "dist", "bundle", "cli.js"), "#!/usr/bin/env node\n");
  await chmod(join(pi, "dist", "bundle", "cli.js"), 0o755);
  const ai = join(pi, "node_modules", "@earendil-works", "pi-ai");
  await write(join(ai, "package.json"), JSON.stringify({ name: "@earendil-works/pi-ai", version, type: "module", exports: { ".": "./index.js" } }));
  await write(join(ai, "index.js"), `export const from = "pi-ai ${version}";\n`);
  await mkdir(join(root, "bin"));
  await symlink(join("..", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js"), join(root, "bin", "pi"));
  return { root, bin: join(root, "bin"), manifest: join(pi, "package.json") };
}

describe("Pi's packages from the pi CLI's npm installation", () => {
  it("finds the first pi on the PATH that is pi's npm package at a version Pier can use", async () => {
    const old = await npmPrefix("1.7.9");
    const current = await npmPrefix("1.9.0");
    const shim = await mkdtemp(join(tmpdir(), "pier-pi-shim-"));
    scratches.push(shim);
    await writeFile(join(shim, "pi"), "#!/bin/sh\n");
    await chmod(join(shim, "pi"), 0o755);

    expect(findPiPackage([shim, old.bin, current.bin].join(delimiter))).toBe(current.manifest);
    expect(findPiPackage([shim, old.bin].join(delimiter))).toBeUndefined();
    expect(findPiPackage(undefined)).toBeUndefined();
  });

  it("lets a process without them import them from there, and leaves what resolves alone", async () => {
    const current = await npmPrefix("1.9.0");
    const outside = await mkdtemp(join(tmpdir(), "pier-pi-host-"));
    scratches.push(outside);
    // A module outside any node_modules, as the runner package's daemon.js is for these specifiers.
    const host = join(outside, "host.mjs");
    await writeFile(
      host,
      [
        `import { borrowPiPackages } from ${JSON.stringify(new URL("./piPackages.ts", import.meta.url).href)};`,
        "const before = await import('@earendil-works/pi-ai').then(() => 'loaded', (error) => error.code);",
        "borrowPiPackages();",
        "const sdk = await import('@earendil-works/pi-coding-agent');",
        "const ai = await import('@earendil-works/pi-ai');",
        "const other = await import('left-pad').then(() => 'loaded', (error) => error.code);",
        "console.log(JSON.stringify({ before, sdk: sdk.from, ai: ai.from, other, url: import.meta.resolve('@earendil-works/pi-ai') }));",
      ].join("\n"),
    );

    const { stdout } = await run(process.execPath, [host], { cwd: outside, env: { PATH: [current.bin, "/usr/bin", "/bin"].join(delimiter) } });
    const seen = JSON.parse(stdout) as Record<string, string>;
    expect(seen).toMatchObject({ before: "ERR_MODULE_NOT_FOUND", sdk: "pi 1.9.0", ai: "pi-ai 1.9.0", other: "ERR_MODULE_NOT_FOUND" });
    expect(seen.url).toContain(join(current.root, "lib", "node_modules"));
  });
});
