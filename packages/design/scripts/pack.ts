/**
 * Makes the public package `@rubycatco/pier-design` as npm would get it (T-1974):
 *
 *   pnpm --filter @pier/design build:package [folder] [release manifest]
 *
 * The folder, `build/design-package/` unless named, gets `package/` and the `pier-design.tgz` npm makes of it. Nothing
 * is published. The package is written from what Pier itself uses: the exports of `src/index.ts`, the stylesheets of
 * `src/`, the samples, and "One look" of the UI Kit guide.
 *
 * Its version is that of the release of Pier it is packed from, which `release/manifest.json` names. Between releases it
 * has none, and npm refuses to publish it.
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import tailwindcss from "@tailwindcss/vite";
import { AtRule, Declaration, parse, Rule, type Container } from "postcss";
import { build as buildScript } from "tsdown";
import { build as buildStyles, runnerImport } from "vite";

import type { KIT_SECTIONS as KitSections } from "../samples/sections.ts";
import type * as Entry from "../src/index.ts";

const home = fileURLToPath(new URL("..", import.meta.url));
const repo = join(home, "../..");
const source = (path: string) => readFile(join(home, path), "utf8");
const NAME = "@rubycatco/pier-design";

/** Pier names its theme on `html`. A page that has the package has the one look, so its root is enough. */
function forAnyPage(css: string): string {
  const plain = css.replaceAll(/html\[data-theme="?pixel-pier"?\]/g, ":root");
  if (plain === css || plain.includes("data-theme")) throw new Error("The stylesheets no longer name Pier's theme as `html[data-theme=\"pixel-pier\"]`.");
  return plain;
}

const findRule = (within: Container, test: (selector: string) => boolean): Rule => {
  const found = within.nodes?.find((node) => node instanceof Rule && test(node.selector));
  if (!(found instanceof Rule)) throw new Error("theme.css has another shape: see where its colors are now.");
  return found;
};
/** The numbers of Pier's own Tasks and Docs in the comments lead nowhere outside. */
const withoutNumbers = (code: string) => code.replaceAll(/ \([TD]-\d+\)/g, "");

/** The variables a rule sets, with the comments on them. */
const variablesIn = (rule: Container) => (rule.nodes ?? []).filter((node) => {
  const on = node.type === "comment" ? node.next() : node;
  return on instanceof Declaration && on.prop.startsWith("--");
}).map((node) => node.clone());

const written = (rule: Rule) => `${rule.selector} {\n${rule.nodes.map((node) => `  ${node.toString()}${node.type === "decl" ? ";" : ""}`).join("\n")}\n}\n`;

/** The variables alone, for a page with neither React nor Tailwind: no reset and no class. */
async function tokens(styles: string): Promise<string> {
  const theme = parse(await source("src/tokens.css")).nodes.find((node) => node instanceof AtRule && node.name === "theme");
  if (!(theme instanceof AtRule)) throw new Error("tokens.css has no @theme.");
  const look = findRule(parse(await source("src/theme.css")), (selector) => selector.startsWith("html[data-theme"));
  const dark = findRule(look, (selector) => selector.includes('[data-scheme="dark"]'));

  const light = new Rule({ selector: ":root" });
  light.append({ prop: "color-scheme", value: "light" }, ...variablesIn(theme), ...variablesIn(look));
  const own = new Set<string>();
  light.walkDecls((decl) => { own.add(decl.prop); });
  // The controls also take colors and type sizes from Tailwind's theme. Its build writes the ones they use at the root.
  const borrowed = new Rule({ selector: ":root" });
  parse(styles).walkAtRules("layer", (layer) => {
    if (layer.params === "theme") layer.walkDecls(/^--(?:color|text)-/, (decl) => { if (!own.has(decl.prop)) borrowed.append({ prop: decl.prop, value: decl.value }); });
  });
  const night = new Rule({ selector: ':root[data-scheme="dark"]' });
  night.append({ prop: "color-scheme", value: "dark" }, ...variablesIn(dark));

  return [
    "/* The colors, type, lines and shadows of Pier, as variables. Put `data-scheme=\"dark\"` on `html` for the dark ones. */",
    written(light),
    "/* Colors and type sizes of Tailwind CSS that Pier's controls use too. */",
    written(borrowed),
    written(night),
  ].join("\n");
}

/** For a project that runs Tailwind itself: the theme and the rules, and where Tailwind finds the classes. */
async function forTailwind(): Promise<string> {
  const files = [...(await source("src/styles.css")).matchAll(/^@import "\.\/([\w]+\.css)";$/gm)].map((match) => match[1]!).filter((file) => file !== "portraits.css");
  // The first comment of each says what the file is to Pier.
  const parts = await Promise.all(files.map(async (file) => (await source(`src/${file}`)).replace(/^\/\*.*?\*\/\n/s, "").replace(/^@import .*\n/gm, "")));
  return `/* Pier's look for a project with Tailwind CSS 4. Import it after "tailwindcss". */\n@import "./fonts.css";\n@import "./portraits.css";\n@source "./index.js";\n\n${withoutNumbers(forAnyPage(parts.join("\n")))}`;
}

/** Runs a module of the package as Vite would load it, drawings and JSX included. */
const load = async <Module>(path: string) => (await runnerImport<Module>(join(home, path), { root: home, configFile: false, logLevel: "error" })).module;

/** The guide an agent reads: the README, the rules of the look from the UI Kit's guide, and the code of each sample. */
async function llms(readme: string): Promise<string> {
  const guide = await readFile(join(repo, "packages/web/UI_KIT.md"), "utf8");
  const look = guide.split("\n## One look\n")[1]?.split("\n## ")[0] ?? "";
  const rules = [...look.matchAll(/^\| (.+?) \| (.+) \|$/gm)].filter(([, part]) => part !== "Part" && part !== "---").map(([, part, rule]) => ({
    part: part!,
    // A link leads to a file of Pier's, which the package does not have. A sentence with one is for whoever builds Pier.
    rule: rule!.split(/(?<=\.) (?=[A-Z`[])/).filter((sentence) => !/\]\([^)]+\)/.test(sentence)).join(" "),
  }));
  // The sky is painted by Pier's own pages, from what is going on in Pier.
  const kept = rules.filter(({ part }) => part !== "Sky");
  if (kept.length === 0 || kept.length === rules.length) throw new Error("\"One look\" of packages/web/UI_KIT.md has another shape.");

  const { KIT_SECTIONS } = await load<{ KIT_SECTIONS: typeof KitSections }>("samples/sections.ts");
  const { ICONS, AGENT_PORTRAITS, HUMAN_PORTRAITS, PORTRAIT_NAMES } = await load<typeof Entry>("src/index.ts");
  const portraits = (ids: readonly (keyof typeof PORTRAIT_NAMES)[]) => ids.map((id) => `\`${id}\` (${PORTRAIT_NAMES[id]})`).join(", ");
  return `${readme.trim()}

## One look

${kept.map(({ part, rule }) => `- **${part}.** ${rule}`).join("\n")}

## Controls

Every name below is an export of \`${NAME}\`. One in capitals is a string of classes for the element that already behaves as needed.

${KIT_SECTIONS.map(({ title, samples }) => `### ${title}\n\n${samples.map(({ name, use, code }) => `#### ${name}\n\n${use}\n\n\`\`\`tsx\n${code.trim()}\n\`\`\``).join("\n\n")}`).join("\n\n")}

## Icons

\`<Icon name="…" />\` takes one of: ${Object.keys(ICONS).map((name) => `\`${name}\``).join(", ")}.

## Portraits

The \`seed\` of a \`Portrait\`. For agents: ${portraits(AGENT_PORTRAITS)}.

For people: ${portraits(HUMAN_PORTRAITS)}.
`;
}

const major = (range = "") => range.replace(/^\^(\d+)\..*$/, "^$1.0.0");

/** What npm needs to know. Of React it takes any release of the major version that Pier runs. */
async function manifest(release: string): Promise<object> {
  const own = JSON.parse(await source("package.json")) as { version: string; license: string; dependencies: Record<string, string>; devDependencies: Record<string, string> };
  const version = existsSync(release) ? (JSON.parse(await readFile(release, "utf8")) as { build: { version: string } }).build.version.replace(/^v/, "") : undefined;
  const css = ["fonts.css", "portraits.css", "styles.css", "tailwind.css", "tokens.css"];
  return {
    name: NAME,
    version: version ?? own.version,
    ...(version === undefined && { private: true }),
    license: own.license,
    description: "The look of Pier: colors, typefaces, controls, icons and portraits for React",
    homepage: "https://github.com/rubycatco/pier-public/tree/main/packages/design",
    repository: { type: "git", url: "git+https://github.com/rubycatco/pier-public.git", directory: "packages/design" },
    type: "module",
    exports: { ".": { types: "./index.d.ts", default: "./index.js" }, ...Object.fromEntries(css.map((file) => [`./${file}`, `./${file}`])), "./llms.txt": "./llms.txt", "./package.json": "./package.json" },
    types: "./index.d.ts",
    sideEffects: ["*.css"],
    dependencies: { "@base-ui/react": own.dependencies["@base-ui/react"] },
    peerDependencies: { "@types/react": major(own.devDependencies["@types/react"]), react: major(own.dependencies.react), "react-dom": major(own.devDependencies["react-dom"]) },
    peerDependenciesMeta: { "@types/react": { optional: true } },
  };
}

async function pack(destination: string, release: string): Promise<string> {
  const out = join(destination, "package");
  await rm(out, { recursive: true, force: true });
  await mkdir(join(out, "fonts"), { recursive: true });
  const write = (file: string, text: string) => writeFile(join(out, file), text);

  const script = async (): Promise<void> => {
    await buildScript({
      cwd: home, config: false, entry: { index: "src/index.ts" }, outDir: out, clean: false, format: "esm", platform: "neutral", target: "es2022", dts: true,
      outExtensions: () => ({ js: ".js", dts: ".d.ts" }), logLevel: "error",
      // Of Pier's protocol only the list of portraits goes in: nothing here does anything by being loaded.
      treeshake: { moduleSideEffects: false },
    });
    for (const file of ["index.js", "index.d.ts"]) await write(file, withoutNumbers(await readFile(join(out, file), "utf8")));
  };
  const styles = async (): Promise<string> => {
    await buildStyles({
      root: home, base: "./", configFile: false, publicDir: false, logLevel: "error", plugins: [tailwindcss()],
      build: {
        outDir: out, emptyOutDir: false, assetsInlineLimit: 0,
        rolldownOptions: {
          input: { styles: join(home, "src/styles.css"), portraits: join(home, "src/portraits.css") },
          output: { assetFileNames: ({ names }) => names[0]?.endsWith(".css") ? "[name][extname]" : "fonts/[name][extname]" },
        },
      },
    });
    const css = forAnyPage(await readFile(join(out, "styles.css"), "utf8"));
    await write("styles.css", css);
    return css;
  };
  const readme = await source("README.md");
  const served = join(repo, "packages/web/public");
  const licenses = (await readdir(served)).filter((file) => file.startsWith("OFL-"));
  await Promise.all([
    script(),
    styles().then(tokens).then((css) => write("tokens.css", css)),
    forTailwind().then((css) => write("tailwind.css", css)),
    source("src/fonts.css").then((css) => write("fonts.css", css)),
    llms(readme).then((text) => write("llms.txt", text)),
    manifest(release).then((json) => write("package.json", `${JSON.stringify(json, null, 2)}\n`)),
    write("README.md", readme),
    cp(join(repo, "LICENSE"), join(out, "LICENSE")),
    notice().then((text) => write("NOTICE", text)),
    ...licenses.map((file) => cp(join(served, file), join(out, "fonts", file))),
  ]);

  const { stdout } = await promisify(execFile)("npm", ["pack", "--json", "--pack-destination", destination], { cwd: out });
  const [packed] = JSON.parse(stdout) as [{ filename: string }];
  const tarball = join(destination, "pier-design.tgz");
  await rename(join(destination, packed.filename), tarball);
  return tarball;
}

/** Pier's notice without the icons of other companies, which are not in the package, and with what is in it from others. */
async function notice(): Promise<string> {
  const [own, rest] = (await readFile(join(repo, "NOTICE"), "utf8")).split(" Third-party assets");
  if (rest === undefined) throw new Error("NOTICE has another shape: see what the package has to say.");
  const tailwind = await readFile(fileURLToPath(new URL("LICENSE", import.meta.resolve("tailwindcss/package.json"))), "utf8");
  return `${own!.replace(/^Pier$/m, "Pier Design")}

The typefaces in fonts/ are under the SIL Open Font License 1.1. The text of each is beside it, as fonts/OFL-*.txt.

styles.css has base styles and utilities of Tailwind CSS, under this license:

${tailwind.trim()}
`;
}

const [destination = join(repo, "build/design-package"), release = join(repo, "release/manifest.json")] = process.argv.slice(2);
console.log(await pack(resolve(destination), resolve(release)));
