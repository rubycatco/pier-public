// Vitest builds one immutable production bundle for all selected WebKit suites.
// The PWA upgrade also needs a genuinely different set of hashed chunks.
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  interface ProvidedContext {
    webBuild: string;
    webUpgradeBuild: string;
  }
}

const root = fileURLToPath(new URL("../..", import.meta.url));
const run = promisify(execFile);

export default async function setup(project: TestProject) {
  let directory: string | undefined;
  const clean = async () => {
    if (directory) await rm(directory, { recursive: true, force: true });
  };

  async function prepare(files: readonly string[]) {
    const paths = files.map((file) => relative(root, file).split(sep).join("/"));
    const needsBundleOnly = paths.includes("tests/webBundleBudget.test.ts");
    const needsBrowser = paths.some(
      (path) => path !== "tests/webBundleBudget.test.ts" && /^tests\/web(?:[^/]*|\/.*)\.test\.ts$/.test(path),
    );
    if (!needsBundleOnly && !needsBrowser) return;
    if (!needsBundleOnly && !(await import("./available.ts")).hasWebKit) return;
    const buildRoot = directory ??= await mkdtemp(join(tmpdir(), "pier-web-build-"));
    const build = async (key: "webBuild" | "webUpgradeBuild", stamp: string) => {
      const outDir = join(buildRoot, stamp);
      await run(
        "pnpm",
        ["--filter", "@pier/web", "exec", "vite", "build", "--bypass-lock", "--emptyOutDir", "--outDir", outDir, "--logLevel", "error"],
        { cwd: root, env: { ...process.env, NODE_ENV: "production", PIER_BUILD_STAMP: stamp } },
      );
      project.provide(key, outDir);
    };
    await build("webBuild", "pwa-v1");
    if (paths.includes("tests/webPwa.test.ts")) await build("webUpgradeBuild", "pwa-v2");
  }

  try {
    await prepare(project.vitest.state.getPaths());
    project.onTestsRerun((specs) => prepare(specs.map((spec) => spec.moduleId)));
    return clean;
  } catch (error) {
    await clean();
    throw error;
  }
}
