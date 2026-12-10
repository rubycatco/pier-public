/** Run from a clean checkout after building the package. Stage the exact bytes to test and ship. */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cwd = fileURLToPath(new URL("..", import.meta.url));
const destination = fileURLToPath(new URL("../../../build/runner-package/", import.meta.url));
const { version, gitSha, dirty } = JSON.parse(await readFile(join(cwd, "dist/build.json"), "utf8"));
const pkg = JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
if (pkg.name !== "@rubycatco/pier" || pkg.version !== version || dirty || gitSha !== git("rev-parse", "HEAD") || git("status", "--porcelain", "--untracked-files=no") !== "") {
  throw new Error("Build @rubycatco/pier from this clean commit before staging it.");
}
const tag = process.argv[2];
if (tag !== undefined) {
  if (tag !== `v${version}` || git("rev-parse", `refs/tags/${tag}^{commit}`) !== gitSha) throw new Error("Tag, commit and package version must match.");
  git("merge-base", "--is-ancestor", gitSha, "origin/main");
}
await mkdir(destination, { recursive: true });
const [packed] = JSON.parse(execFileSync("npm", ["pack", "--json", "--pack-destination", destination], { cwd, encoding: "utf8" }));
const file = join(destination, "pier.tgz");
await rename(join(destination, packed.filename), file);
const sha256 = createHash("sha256").update(await readFile(file)).digest("hex");
// installScript: this package's daemon installs and upgrades the service on macOS and Linux as /install.sh expects.
await writeFile(join(destination, "manifest.json"), JSON.stringify({ version, gitSha, sha256, installScript: true }) + "\n");
console.log(`@rubycatco/pier ${version} (${gitSha}) sha256 ${sha256}`);
