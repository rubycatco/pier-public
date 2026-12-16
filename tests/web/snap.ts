// `pnpm snap <route…>`: screenshots of the page as a person sees it, at desktop and phone size, light and dark,
// against an in-memory Pier seeded with example data (snapSeed.ts). For looking at a change, not for comparing
// pixels: nothing here passes or fails on how a picture looks. `pnpm snap --help` says how to use it.

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import type { BrowserContextOptions, Page } from "playwright";

import { parseRef } from "../../packages/shared/src/protocol/refs.ts";
import { hashForRef, hashForTarget } from "../../packages/web/src/routeHash.ts";
import { seedSnapWorld, SNAP_NAMES, type SnapWorld } from "./snapSeed.ts";
import { startWebStack, type WebStack } from "./stack.ts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const run = promisify(execFile);

const SIZES = {
  desktop: { viewport: { width: 1280, height: 800 } },
  mobile: { viewport: { width: 375, height: 812 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
} as const satisfies Record<string, BrowserContextOptions>;

/** The sizes with a taller window (to fit a whole conversation) or another phone width, as asked. */
function sizesFor(height: number | undefined, phoneWidth: number | undefined): Record<string, BrowserContextOptions> {
  const sized = (options: BrowserContextOptions, width?: number): BrowserContextOptions => ({
    ...options,
    viewport: { width: width ?? options.viewport!.width, height: height ?? options.viewport!.height },
  });
  return { desktop: sized(SIZES.desktop), mobile: sized(SIZES.mobile, phoneWidth) };
}
const THEMES = ["light", "dark"] as const;
/** The looks people can pick in Settings (`packages/web/src/theme.ts`). */
const LOOKS = ["pixel-pier", "letterpress"] as const;
type Look = (typeof LOOKS)[number];

/** How long a view may take to show its content before the picture is taken anyway, with an error. */
const READY_TIMEOUT_MS = 15_000;
/** The page counts as drawn once its DOM has not changed for this long. */
const QUIET_MS = 300;

/** The fragment a route names: a fragment (`#/board`), a path (`/board`), `@handle`, or a reference (`T-3`, `#general:3`, `D-1`). */
function hashForRoute(route: string, viewer: string): string {
  const text = route.trim();
  if (text.startsWith("#/")) return text;
  if (text.startsWith("/")) return `#${text}`;
  if (/^@[^\s:]+$/.test(text)) return hashForTarget(text);
  const ref = parseRef(text);
  const hash = ref === undefined ? undefined : hashForRef(ref, viewer);
  if (hash === undefined) throw new Error(`Cannot tell which page "${route}" is: give a fragment like #/board or a reference like T-3.`);
  return hash;
}

/** A directory name for a route: `#/c/general:3` → `c-general-3`. */
function slugForHash(hash: string): string {
  let path = hash.replace(/^#\/?/, "");
  try {
    path = decodeURIComponent(path);
  } catch {
    // Keep it as written.
  }
  const slug = path
    .replace(/[^A-Za-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  return slug === "" ? "home" : slug;
}

// Run in the page as strings: the repository's TypeScript has no DOM types outside packages/web.
const VIEW_READY = `(() => {
  if (document.querySelector("input#token")) return false;
  if (!document.querySelector('main header, nav[aria-label="Conversations"]')) return false;
  if (document.querySelector('[aria-busy="true"]')) return false;
  for (const element of document.querySelectorAll("body *")) {
    if (element.childElementCount === 0 && /^Loading\\b/.test(element.textContent.trim()) && element.getClientRects().length > 0) return false;
  }
  return true;
})()`;
const SETTLED = `document.fonts.ready.then(() => new Promise((settled) => {
  let timer = setTimeout(done, ${QUIET_MS});
  const observer = new MutationObserver(() => {
    clearTimeout(timer);
    timer = setTimeout(done, ${QUIET_MS});
  });
  function done() {
    observer.disconnect();
    requestAnimationFrame(() => requestAnimationFrame(() => settled(undefined)));
  }
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
}))`;

/** Waits until the view shows its content: signed in, nothing loading or busy, fonts in, and the DOM at rest. */
async function waitForView(page: Page): Promise<void> {
  // Polled from here: the page's CSP refuses the string predicates `waitForFunction` re-evaluates in the page.
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (!(await page.evaluate(VIEW_READY))) {
    if (Date.now() > deadline) throw new Error(`The view still showed no content after ${READY_TIMEOUT_MS / 1000} s.`);
    await new Promise((next) => setTimeout(next, 100));
  }
  await Promise.race([
    page.evaluate(SETTLED),
    new Promise((_, reject) => setTimeout(() => reject(new Error(`The page kept changing for ${READY_TIMEOUT_MS / 1000} s.`)), READY_TIMEOUT_MS)),
  ]);
}

interface Shot {
  readonly route: string;
  readonly path: string;
  /** Console errors, uncaught exceptions, and a view that never showed its content. */
  readonly errors: readonly string[];
}

/** Shoots each route at each size and theme, one signed-in browser context per size and theme. */
async function snapRoutes(stack: WebStack, routes: readonly string[], out: string, look: Look, sizes: Record<string, BrowserContextOptions>): Promise<Shot[]> {
  const viewer = stack.workspace.owner.handle;
  const hashes = routes.map((route) => ({ route, hash: hashForRoute(route, viewer) }));
  const shots: Shot[] = [];
  for (const [size, sizeOptions] of Object.entries(sizes)) {
    for (const theme of THEMES) {
      const context = await stack.browser.newContext({ ...sizeOptions, colorScheme: theme, reducedMotion: "reduce", serviceWorkers: "block" });
      try {
        // The look is chosen per browser, as in Settings; Pixel Pier is the default when nothing is stored.
        if (look !== "pixel-pier") await context.addInitScript(`localStorage.setItem("pier.theme", ${JSON.stringify(look)})`);
        await stack.signIn(await context.newPage());
        for (const { route, hash } of hashes) {
          // A page of its own for each route: a fresh load, as when a person opens a link, and the errors are its own.
          const page = await context.newPage();
          const errors: string[] = [];
          page.on("console", (message) => {
            if (message.type() === "error") errors.push(message.text());
          });
          page.on("pageerror", (error) => errors.push(error.message));
          await page.goto(`${stack.server.url}/${hash}`);
          await waitForView(page).catch((error: unknown) => errors.push(`Not ready: ${error instanceof Error ? error.message : String(error)}`));
          const directory = join(out, slugForHash(hash));
          await mkdir(directory, { recursive: true });
          const path = join(directory, `${size}-${theme}.png`);
          await page.screenshot({ path, animations: "disabled", caret: "hide" });
          shots.push({ route, path, errors: [...errors] });
          await page.close();
        }
      } finally {
        await context.close();
      }
    }
  }
  return shots;
}

function describeWorld(world: SnapWorld): string {
  return [
    `Signed in as @${SNAP_NAMES.owner}; agents @${SNAP_NAMES.agent} and @${world.secondAgent}.`,
    `${world.channel} has a thread under message ${world.threadSeq}.`,
    `Tasks: ${world.tasks.todo} todo, ${world.tasks.inProgress} in progress, ${world.tasks.answer} waits for an answer, ${world.tasks.approval} for an approval, ${world.tasks.questions} for a card of questions (${world.tasks.answeredQuestions} answered one), ${world.tasks.done} done.`,
    `${world.tasks.plan} is a plan with work made from it and a follow-up that names it: its Links (#/t/${world.tasks.plan}?v=links).`,
    `${world.tasks.watched} has a pull request's checks and Codex reviews through three pushes.`,
    `Doc ${world.doc}.`,
  ].join("\n");
}

const USAGE = `Usage: pnpm snap <route…> [--out <dir>] [--look letterpress] [--height <px>] [--phone-width <px>]

Screenshots of the first screen of each route against an in-memory Pier with example data: desktop
(1280×800) and phone (375×812 at 2×), light and dark. It builds the page from this checkout first.

A route is a fragment (#/board), a path (/runs), @handle, or a reference (T-3, #general:3, D-1).
The example data: #general with a thread under message 3, a DM with @keel, Tasks T-1 to T-7
(todo, in progress, waiting for an answer, waiting for an approval, a card of questions answered,
a card of questions waiting, done), a chain of Tasks T-8 to T-12 for the Links view, Doc D-1, Docs D-5 and D-6 with
pier-view blocks, a Task whose pull request was watched through three pushes, Runs.

  --out <dir>   Where the pictures go (default: .snap in the repository), as <dir>/<route>/<size>-<theme>.png.
  --look <look> The look chosen in Settings: pixel-pier (default) or letterpress.
  --height <px> A taller (or shorter) window at both sizes, to fit a whole conversation in one picture.
  --phone-width <px>  The phone's width instead of 375, such as 430 for a large phone.
`;

function pixels(value: string | undefined, name: string): number | undefined {
  if (value === undefined) return undefined;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 200 || number > 10_000) throw new Error(`--${name} must be a whole number of pixels from 200 to 10000.`);
  return number;
}

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { out: { type: "string" }, look: { type: "string" }, height: { type: "string" }, "phone-width": { type: "string" }, help: { type: "boolean" } },
  });
  const sizes = sizesFor(pixels(values.height, "height"), pixels(values["phone-width"], "phone-width"));
  const look = values.look ?? "pixel-pier";
  if (!(LOOKS as readonly string[]).includes(look)) {
    process.stderr.write(`--look must be one of ${LOOKS.join(", ")}.\n`);
    return 2;
  }
  if (values.help || positionals.length === 0) {
    (values.help ? process.stdout : process.stderr).write(USAGE);
    return values.help ? 0 : 2;
  }
  const out = resolve(values.out ?? join(root, ".snap"));
  // The server logs slow requests to stdout, which is for the pictures' paths.
  console.log = () => undefined;

  const started = Date.now();
  await using cleanup = new AsyncDisposableStack();
  const buildDir = await mkdtemp(join(tmpdir(), "pier-snap-web-"));
  cleanup.defer(() => rm(buildDir, { recursive: true, force: true }));
  process.stderr.write("Building the page…\n");
  await run(
    "pnpm",
    ["--filter", "@pier/web", "exec", "vite", "build", "--bypass-lock", "--emptyOutDir", "--outDir", buildDir, "--logLevel", "error"],
    { cwd: root, env: { ...process.env, NODE_ENV: "production" } },
  );
  const stack = cleanup.use(await startWebStack({ webBuild: buildDir, names: SNAP_NAMES }));
  const world = await seedSnapWorld(stack);
  process.stderr.write(`${describeWorld(world)}\n`);
  const shots = await snapRoutes(stack, positionals, out, look as Look, sizes);
  let failed = false;
  for (const shot of shots) {
    process.stdout.write(`${shot.path}\n`);
    for (const error of shot.errors) {
      failed = true;
      process.stderr.write(`  ${shot.route}: ${error}\n`);
    }
  }
  process.stderr.write(`${shots.length} pictures in ${((Date.now() - started) / 1000).toFixed(1)} s.\n`);
  return failed ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exit(1);
  },
);
