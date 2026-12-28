/**
 * Test support: a `codex` that signs in by a one-time code and does nothing else (T-2265). The library runs it as it
 * runs the real one, over its app-server's JSON-RPC, so what is tested is Pier with the library's own login. Not for
 * production code.
 *
 * It keeps its account in `$CODEX_HOME/auth.json` and is steered through files in the same directory: it gives out a
 * code, then waits for `confirm.json` (`FakeConfirm`), stores the account it names, and reports as it says.
 */

import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const FAKE_CODE = "WXYZ-12345";
export const FAKE_LINK = "https://auth.openai.com/codex/device";

export interface FakeConfirm {
  /** The account it signs in to; without one it stores nothing. */
  readonly email?: string;
  /** What it says then: that it went through, that it failed and why, or nothing at all. */
  readonly report: "success" | "nothing" | { readonly error: string };
}

const SCRIPT = `#!${process.execPath}
const { existsSync, readFileSync, writeFileSync, renameSync, unlinkSync, appendFileSync } = require("node:fs");
const { join } = require("node:path");
const home = process.env.CODEX_HOME;
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("codex-cli 0.177.3"); process.exit(0); }
if (args[0] !== "app-server") process.exit(2);
if (args.includes("--help")) { console.log("Usage: codex app-server [OPTIONS]\\n      --listen <URL>"); process.exit(0); }
appendFileSync(join(home, "pids"), process.pid + "\\n");
const say = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const auth = join(home, "auth.json");
const account = () => existsSync(auth) ? { type: "chatgpt", email: JSON.parse(readFileSync(auth, "utf8")).email, planType: "plus" } : null;
const link = existsSync(join(home, "link")) ? readFileSync(join(home, "link"), "utf8") : ${JSON.stringify(FAKE_LINK)};
let rest = "";
process.stdin.on("data", (data) => {
  const lines = (rest + data).split("\\n");
  rest = lines.pop();
  for (const line of lines) if (line.trim() !== "") handle(JSON.parse(line));
});
process.stdin.on("end", () => process.exit(0));
function handle({ id, method }) {
  if (id === undefined) return;
  if (method === "initialize") return say({ id, result: { userAgent: "codex/0.177.3", codexHome: home } });
  if (method === "account/read") return say({ id, result: { account: account(), requiresOpenaiAuth: true } });
  if (method !== "account/login/start") return say({ id, error: { code: -32601, message: "not in this fake" } });
  if (existsSync(join(home, "refuse"))) return say({ id, error: { code: -32600, message: readFileSync(join(home, "refuse"), "utf8") } });
  say({ id, result: { type: "chatgptDeviceCode", loginId: "l-1", verificationUrl: link, userCode: ${JSON.stringify(FAKE_CODE)} } });
  const confirm = join(home, "confirm.json");
  const poll = setInterval(() => {
    if (!existsSync(confirm)) return;
    clearInterval(poll);
    const { email, report } = JSON.parse(readFileSync(confirm, "utf8"));
    unlinkSync(confirm);
    if (email !== undefined) { writeFileSync(auth + ".tmp", JSON.stringify({ email })); renameSync(auth + ".tmp", auth); }
    if (report === "nothing") return writeFileSync(join(home, "stored"), "");
    say({ method: "account/login/completed", params: { loginId: "l-1", success: report === "success", error: report === "success" ? null : report.error } });
  }, 10);
}
`;

export interface FakeCodex {
  /** What a process needs in its environment to find it: `PATH` with it first, and its own `CODEX_HOME`. */
  readonly env: { readonly PATH: string; readonly CODEX_HOME: string };
  readonly home: string;
  confirm(as: FakeConfirm): Promise<void>;
  /** It gives this link instead of its vendor's. */
  givesLink(link: string): Promise<void>;
  /** It refuses to begin, with these words. */
  refuses(words: string): Promise<void>;
  /** The account it is signed in to. */
  account(): Promise<string | undefined>;
  /** The processes of its app-server that still run. */
  running(): Promise<number[]>;
  remove(): Promise<void>;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function fakeCodex(signedInTo?: string): Promise<FakeCodex> {
  const root = await mkdtemp(join(tmpdir(), "pier-codex-"));
  const home = join(root, "home");
  await mkdir(home);
  await writeFile(join(root, "codex"), SCRIPT);
  await chmod(join(root, "codex"), 0o755);
  if (signedInTo !== undefined) await writeFile(join(home, "auth.json"), JSON.stringify({ email: signedInTo }));
  return {
    env: { PATH: `${root}:${process.env.PATH ?? ""}`, CODEX_HOME: home },
    home,
    async confirm(as) {
      await writeFile(join(home, "confirm.tmp"), JSON.stringify(as));
      await rename(join(home, "confirm.tmp"), join(home, "confirm.json"));
    },
    givesLink: (link) => writeFile(join(home, "link"), link),
    refuses: (words) => writeFile(join(home, "refuse"), words),
    account: async () => {
      const stored = await readFile(join(home, "auth.json"), "utf8").catch(() => undefined);
      return stored === undefined ? undefined : (JSON.parse(stored) as { email: string }).email;
    },
    running: async () => (await readFile(join(home, "pids"), "utf8").catch(() => "")).split("\n").filter(Boolean).map(Number).filter(alive),
    remove: () => rm(root, { recursive: true, force: true }),
  };
}
