/**
 * Pier's public design package as someone outside gets it (T-1974): packed, unpacked into a project in a temporary
 * folder, and used there with the examples of its README.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import type { Page } from "playwright";

const run = promisify(execFile);
const repo = fileURLToPath(new URL("../..", import.meta.url));
const design = join(repo, "packages/design");
const TYPES: Readonly<Record<string, string>> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2" };

/** Where the workspace has a package: what npm would put in the project's `node_modules`. */
function installed(name: string): string {
  const found = [design, repo].map((from) => join(from, "node_modules", name)).find((path) => existsSync(path));
  if (found === undefined) throw new Error(`The package declares ${name}, which the workspace does not have.`);
  return found;
}

const html = (body: string) => `<!doctype html><html lang="en"><body>${body}</body></html>\n`;

/** The README's three ways to use the package, each a page of the project. */
const WAYS = ["styles", "tailwind", "tokens"] as const;
export type Way = (typeof WAYS)[number];

export async function installDesignPackage() {
  const root = await mkdtemp(join(tmpdir(), "pier-design-"));
  const remove = () => rm(root, { recursive: true, force: true });
  try {
    // As it is packed in a public release, whose tree names its version.
    const release = join(root, "manifest.json");
    await writeFile(release, JSON.stringify({ build: { version: "v9.8.7" } }));
    await run("node", [join(design, "scripts/pack.ts"), root, release], { cwd: repo });
    const project = join(root, "project");
    const modules = join(project, "node_modules");
    const home = join(modules, "@rubycatco/pier-design");
    await mkdir(home, { recursive: true });
    await run("tar", ["-xzf", join(root, "pier-design.tgz"), "-C", home, "--strip-components", "1"]);

    // Only what the package says it needs, and the tools of the project. What it uses without saying so is missing here.
    const manifest = JSON.parse(await readFile(join(home, "package.json"), "utf8")) as { dependencies: Record<string, string>; peerDependencies: Record<string, string> };
    for (const name of [...Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies }), "@types/react-dom", "@tailwindcss/vite", "tailwindcss", "vite"]) {
      await mkdir(dirname(join(modules, name)), { recursive: true });
      await symlink(installed(name), join(modules, name));
    }

    const readme = await readFile(join(home, "README.md"), "utf8");
    const examples = [...readme.matchAll(/^```(tsx|css)\n(.*?)^```$/gms)].map(([, language, code]) => ({ language, code: code! }));
    const [app, tailwind, tokens] = examples;
    if (examples.map(({ language }) => language).join() !== "tsx,css,css") throw new Error("The README has other examples than its three ways.");
    const files: Record<string, string> = {
      "package.json": JSON.stringify({ type: "module", private: true }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { target: "es2022", module: "esnext", moduleResolution: "bundler", jsx: "react-jsx", strict: true, noEmit: true, skipLibCheck: false, allowImportingTsExtensions: true, types: ["vite/client"] }, include: ["*.tsx", "samples"] }),
      "vite.config.js": "import tailwindcss from \"@tailwindcss/vite\";\nexport default ({ mode }) => ({\n  base: \"./\",\n  plugins: mode === \"tailwind\" ? [tailwindcss()] : [],\n  build: { outDir: `dist/${mode}`, rolldownOptions: { input: `${mode}.html` } },\n});\n",
      "styles.tsx": app!.code,
      "styles.html": html('<div id="root"></div><p class="mt-5">Below</p><script type="module" src="./styles.tsx"></script>'),
      // A choice as most people write it, with plain labels and the setter of a state.
      "choice.tsx": `import { useState } from "react";
import { Segmented, Select } from "@rubycatco/pier-design";
export function Choice() {
  const [view, setView] = useState<"open" | "done">("open");
  return (
    <>
      <Segmented label="View" options={["open", "done"]} labels={{ open: "Open", done: "Done" }} value={view} onChange={setView} />
      <Select label="View" options={[{ value: "open", label: "Open" }, { value: "done", label: "Done" }]} value={view} onChange={setView} />
    </>
  );
}
`,
      "tailwind.css": tailwind!.code,
      // The same page, with the project's own Tailwind and a class that only the project uses.
      "tailwind.tsx": app!.code.replace("@rubycatco/pier-design/styles.css", "./tailwind.css"),
      "tailwind.html": html('<div id="root"></div><p class="mt-[37px]">Mine</p><script type="module" src="./tailwind.tsx"></script>'),
      "tokens.css": tokens!.code,
      "tokens.html": html('<link rel="stylesheet" href="./tokens.css"><h1>Plain</h1><p class="note">A note</p>'),
    };
    await Promise.all(Object.entries(files).map(([file, text]) => writeFile(join(project, file), text)));
    // The samples too, as someone writes them who has the package: their types say whether each control can be used so.
    await cp(join(design, "samples"), join(project, "samples"), { recursive: true });
    for (const file of (await readdir(join(project, "samples"))).filter((name) => /\.tsx?$/.test(name))) {
      const path = join(project, "samples", file);
      await writeFile(path, (await readFile(path, "utf8")).replaceAll(/"\.\.\/src\/\w+\.tsx?"/g, '"@rubycatco/pier-design"'));
    }

    return {
      /** What is in the package, by path. */
      files: (await readdir(home, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name).slice(home.length + 1).split(sep).join("/")).toSorted(),
      read: (file: string) => readFile(join(home, file), "utf8"),
      /** Checks the types of the project, those of the package included, and builds its pages. */
      build: async () => {
        // The compiler writes what is wrong to its output, which the error of a failed command leaves out.
        await run(join(repo, "node_modules/.bin/tsc"), ["-p", project], { cwd: project }).catch((error: { stdout: string }) => {
          throw new Error(`The project does not pass the type check:\n${error.stdout}`);
        });
        await Promise.all(WAYS.map((way) => run("node", [join(modules, "vite/bin/vite.js"), "build", "--mode", way, "--logLevel", "error"], { cwd: project })));
      },
      /** Opens the page of one of the ways. */
      open: async (page: Page, way: Way) => {
        await page.route("http://project.test/**", async (route) => {
          const path = new URL(route.request().url()).pathname;
          const body = await readFile(join(project, "dist", way, path)).catch(() => undefined);
          await route.fulfill(body === undefined ? { status: 404 } : { body, contentType: TYPES[extname(path)] ?? "application/octet-stream" });
        });
        await page.goto(`http://project.test/${way}.html`);
      },
      [Symbol.asyncDispose]: remove,
    };
  } catch (error) {
    await remove();
    throw error;
  }
}
