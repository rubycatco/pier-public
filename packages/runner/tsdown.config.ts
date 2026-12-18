import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { defineConfig, type UserConfig } from "tsdown";

// The npm package: the CLI and the daemon, built apart so that `pier.js` stays one file with no
// dependencies (an agent starts it many times a turn) and loads `daemon.js` only for `pier daemon`.
// `run.js` is each Run's own process, which the daemon starts (T-1138): built with the daemon, they share chunks.
//
// Everything is bundled but what package.json lists under dependencies, which npm installs with the
// package. The runtimes' library goes into the bundle too, as the workspace has it (patches applied):
// as a dependency, `npm install --global` would also install the optional dependencies the workspace
// leaves out, some 200 packages that Pier never loads, and `--omit=optional` does not stop it there.
// The Pi packages are the exception: the Pi runtime needs them in the daemon (115 packages, 165 MB), so the
// package leaves them out unbundled and uninstalled, and Pi reports itself unavailable there. Its first
// version runs from a copy of the repository. undici, which only the Pi runtime loads, stays out with them.

const { version } = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8")) as { version: string };
// Every build says which commit it is; one that cannot is not built.
const git = (...args: string[]): string => execFileSync("git", args, { encoding: "utf8" }).trim();
const gitSha = git("rev-parse", "HEAD");
const commit = gitSha.slice(0, 12);
const changed = git("status", "--porcelain", "--untracked-files=no") !== "";
const stamped = `${version}+${commit}${changed ? ".dirty" : ""}`;

/** The package a bundled module belongs to: the nearest package.json with a name, as a directory may hold one with only a type. */
function packageOf(moduleId: string): { name: string; version: string; directory: string } | undefined {
  if (!moduleId.includes("/node_modules/")) return undefined;
  for (let directory = dirname(moduleId); directory.includes("/node_modules/"); directory = dirname(directory)) {
    const manifest = join(directory, "package.json");
    if (!existsSync(manifest)) continue;
    const { name, version: packageVersion } = JSON.parse(readFileSync(manifest, "utf8")) as { name?: string; version?: string };
    if (name !== undefined) return { name, version: packageVersion ?? "", directory };
  }
  return undefined;
}

const repositoryRoot = new URL("../../", import.meta.url).pathname;

/**
 * What Pier changed in a bundled package, from the patch pnpm applies to it (pnpm-workspace.yaml,
 * patchedDependencies): the files, and the patch's own "Pier patch:" comments. Licences such as
 * Apache-2.0 §4(b) ask a modified copy to say so.
 */
function modifications(name: string, packageVersion: string): string | undefined {
  const file = `patches/${name.replace("/", "__")}@${packageVersion}.patch`;
  const path = join(repositoryRoot, file);
  if (!existsSync(path)) return undefined;
  const patch = readFileSync(path, "utf8");
  const files = [...patch.matchAll(/^diff --git a\/(\S+)/gm)].map(([, patched]) => `\`${patched}\``);
  const notes = [...patch.matchAll(/^\+.*?Pier patch: (.+?)(?:\s*\*\/)?$/gm)].map(([, note]) => `- ${note}`);
  return `**Modified.** This copy has Pier's patch \`${file}\` applied, which changes ${files.join(", ")}:\n\n${notes.join("\n")}`;
}

/** Writes the licence and notices of every package bundled into the build, which their licences ask to keep with it. */
const thirdPartyLicenses = {
  name: "third-party-licenses",
  generateBundle(this: { emitFile(file: { type: "asset"; fileName: string; source: string }): void }, _options: unknown, bundle: Record<string, { type: string; moduleIds?: string[] }>) {
    this.emitFile({ type: "asset", fileName: "build.json", source: JSON.stringify({ version, gitSha, dirty: changed }) });
    const packages = new Map<string, string>();
    for (const output of Object.values(bundle)) {
      for (const id of output.type === "chunk" ? (output.moduleIds ?? []) : []) {
        const found = packageOf(id);
        if (found !== undefined) packages.set(`${found.name}@${found.version}`, found.directory);
      }
    }
    const sections = [...packages].toSorted(([a], [b]) => a.localeCompare(b)).map(([name, directory]) => {
      const texts = readdirSync(directory)
        .filter((file) => /^(licen[cs]e|notice|copying)([.-][\w.-]+)?$/i.test(file))
        .toSorted()
        .map((file) => readFileSync(join(directory, file), "utf8").trim());
      if (texts.length === 0) throw new Error(`${name} is bundled but has no licence file to keep with it.`);
      const at = name.lastIndexOf("@");
      const modified = modifications(name.slice(0, at), name.slice(at + 1));
      return `## ${name}\n\n${modified === undefined ? "" : `${modified}\n\n`}${texts.join("\n\n")}\n`;
    });
    this.emitFile({
      type: "asset",
      fileName: "THIRD_PARTY_LICENSES.md",
      source: `# Third-party licences\n\nThe daemon bundles these packages; their licences and notices follow.\n\n${sections.join("\n")}`,
    });
  },
};

const common: UserConfig = {
  format: "esm",
  platform: "node",
  target: "node24",
  outExtensions: () => ({ js: ".js" }),
  dts: false,
  // Both builds write into dist/; the build script empties it first.
  clean: false,
};

const build = { PIER_PACKAGE_BUILD: JSON.stringify({ version: stamped, sha: gitSha }) };

export default defineConfig([
  // The command says its version too (pier --version): the same as the daemon's.
  { ...common, entry: { pier: "../cli/src/pier.ts" }, define: build },
  {
    ...common,
    entry: { daemon: "../daemon/src/command.ts", run: "../daemon/src/runs/host/main.ts" },
    define: build,
    // Bundling the dependencies is meant; scripts/verify.ts checks what stays outside.
    deps: { onlyBundle: false, neverBundle: [/^@earendil-works\//, "undici"] },
    plugins: [thirdPartyLicenses],
  },
]);
