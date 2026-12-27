import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { posix, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { build, defineConfig, type Plugin, type ResolvedConfig } from "vite";

import { readKeptShapes } from "./src/kept/shapes.ts";
import {
  isSharedAppUiModule,
  shouldPrecacheShellPath,
  shouldPrecompressPath,
  vendorChunkName,
} from "./src/pwa/webBundle.ts";
import { injectBuildMeta, injectViewSourceBanner } from "./src/pwa/viewSourceBanner.ts";

const brotliCompressAsync = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

// `pnpm --filter @pier/web dev` serves the page with hot reload and passes the
// API and the event socket on to a Pier server. In production the server
// itself serves the built page, so both always share one origin.
const pierServer = process.env.PIER_URL ?? "http://127.0.0.1:3000";

async function collectShellFiles(outDir: string): Promise<{ readonly version: string; readonly manifestPaths: readonly string[] }> {
  const found: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = `/${relative(outDir, fullPath).split(sep).join(posix.sep)}`;
      if (shouldPrecacheShellPath(rel)) found.push(rel);
    }
  };
  await walk(outDir);
  found.sort();

  const overall = createHash("sha256");
  for (const webPath of found) {
    const bytes = await readFile(resolve(outDir, webPath.slice(1)));
    const fileDigest = createHash("sha256").update(bytes).digest("hex");
    overall.update(`${webPath}:${fileDigest}\n`);
  }
  return {
    version: overall.digest("hex").slice(0, 12),
    manifestPaths: found,
  };
}

/**
 * Emits maximum-compression `.br` (Brotli quality 11, text mode) and `.gz` (gzip level 9)
 * sidecars for compressible static assets in `outDir`, skipping any sidecar that does not
 * shrink the file. Runs after `sw.js` is built so `sw.js` itself is precompressed without
 * ever entering `PIER_SW_MANIFEST`.
 */
async function precompressDist(outDir: string): Promise<void> {
  const targets: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = resolve(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = `/${relative(outDir, fullPath).split(sep).join(posix.sep)}`;
      if (shouldPrecompressPath(rel)) targets.push(fullPath);
    }
  };
  await walk(outDir);

  await Promise.all(
    targets.map(async (fullPath) => {
      const raw = await readFile(fullPath);
      const [br, gz] = await Promise.all([
        brotliCompressAsync(raw, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 11,
            [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.byteLength,
          },
        }),
        gzipAsync(raw, { level: 9 }),
      ]);
      const writes: Promise<void>[] = [];
      if (br.byteLength < raw.byteLength) writes.push(writeFile(`${fullPath}.br`, br));
      if (gz.byteLength < raw.byteLength) writes.push(writeFile(`${fullPath}.gz`, gz));
      await Promise.all(writes);
    }),
  );
}

/**
 * Compiles `src/sw/sw.ts` into `<outDir>/sw.js` after the web bundle is emitted,
 * embedding a content hash of every static shell asset so deployments roll forward cleanly.
 */
function pierServiceWorkerPlugin(stamp: string | undefined): Plugin {
  let resolved: ResolvedConfig | undefined;
  return {
    name: "pier-service-worker",
    apply: "build",
    configResolved(config) {
      resolved = config;
    },
    renderChunk(code) {
      if (stamp === undefined || stamp === "") return null;
      return `${code}\nglobalThis.__pierBuild=${JSON.stringify(stamp)};\n`;
    },
    async closeBundle() {
      if (resolved === undefined) return;
      const outDir = resolve(resolved.root, resolved.build.outDir);
      const { version, manifestPaths } = await collectShellFiles(outDir);
      await build({
        configFile: false,
        root: resolved.root,
        publicDir: false,
        logLevel: "silent",
        define: {
          PIER_SW_VERSION: JSON.stringify(version),
          PIER_SW_MANIFEST: JSON.stringify(manifestPaths),
        },
        build: {
          outDir,
          emptyOutDir: false,
          sourcemap: false,
          minify: true,
          rollupOptions: {
            input: resolve(resolved.root, "src/sw/sw.ts"),
            output: {
              format: "iife",
              entryFileNames: "sw.js",
            },
          },
        },
      });
      await precompressDist(outDir);
    },
  };
}

const textOf = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.trim() : undefined);

/** What the release manifest says of the build this page is part of: the deploy writes one, and each published source has one. */
function readReleaseBuild(rootDir: string): { readonly commit?: string | undefined; readonly version?: string | undefined } {
  try {
    const manifest = JSON.parse(readFileSync(resolve(rootDir, "../../release/manifest.json"), "utf8")) as {
      readonly build?: { readonly commit?: unknown; readonly version?: unknown };
    };
    return { commit: textOf(manifest.build?.commit), version: textOf(manifest.build?.version) };
  } catch {
    // A checkout of the development repository has no release manifest.
    return {};
  }
}

function resolveBuildCommit(rootDir: string): string | undefined {
  for (const key of ["PIER_BUILD_COMMIT", "GITHUB_SHA", "GIT_COMMIT", "SOURCE_COMMIT"] as const) {
    const value = process.env[key]?.trim();
    if (value !== undefined && value !== "") return value;
  }
  const released = readReleaseBuild(rootDir).commit;
  if (released !== undefined) return released;
  try {
    const sha = execFileSync("git", ["rev-parse", "--short=7", "HEAD"], {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (sha !== "") return sha;
  } catch {
    // Container web build stages exclude `.git` and may not ship `git`.
  }
  const stamp = process.env.PIER_BUILD_STAMP?.trim();
  return stamp !== undefined && stamp !== "" ? stamp : undefined;
}

/**
 * Injects the compact View-Source ASCII lighthouse banner and commit label at the top of `index.html`, and the
 * release's commit, or its version when it names no commit, as `<meta name="pier-build">`.
 */
function pierViewSourceBannerPlugin(): Plugin {
  let commit: string | undefined;
  let release: ReturnType<typeof readReleaseBuild> = {};
  return {
    name: "pier-view-source-banner",
    configResolved(config) {
      commit = resolveBuildCommit(config.root);
      release = readReleaseBuild(config.root);
    },
    transformIndexHtml: {
      order: "post",
      handler(html) {
        // Only a release manifest names the build to the page: the server's `/api/version` reports the same
        // manifest, while a commit from git or the environment may differ from what the server says (T-579).
        return injectBuildMeta(injectViewSourceBanner(html, commit), release.commit ?? release.version);
      },
    },
  };
}

const buildStamp = process.env.PIER_BUILD_STAMP;

export default defineConfig({
  plugins: [react(), tailwindcss(), pierViewSourceBannerPlugin(), pierServiceWorkerPlugin(buildStamp)],
  define: { PIER_KEPT_SHAPES: JSON.stringify(readKeptShapes(import.meta.dirname)) },
  build: {
    rolldownOptions: {
      output: {
        codeSplitting: {
          includeDependenciesRecursively: false,
          groups: [
            {
              debugName: "vendor",
              priority: 20,
              name: (moduleId) => vendorChunkName(moduleId),
            },
            {
              debugName: "shared-ui",
              priority: 10,
              name: "shared-ui",
              test: (moduleId) => isSharedAppUiModule(moduleId),
            },
          ],
        },
      },
    },
  },
  server: {
    proxy: {
      // Host is passed through unchanged, so it matches the page's Origin, as the server requires of
      // anything done with the sign-in cookie. A plain string here would turn changeOrigin on.
      "/api": { target: pierServer, changeOrigin: false },
      "/auth": { target: pierServer, changeOrigin: false },
      "/p": { target: pierServer, changeOrigin: false },
      "/robots.txt": { target: pierServer, changeOrigin: false },
      "/ws/web": { target: pierServer, ws: true, changeOrigin: false },
    },
  },
});
