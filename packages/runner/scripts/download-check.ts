/** Use the deployed image's browser and runner entry points with credentials from the temporary stack. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RUNNER_PACKAGE_PATH, SESSION_KEY_HEADER, type RunnerPackageMetadata } from "@pier/shared/protocol";

const [origin, directory] = process.argv.slice(2);
if (!origin || !directory || new URL(origin).hostname !== "127.0.0.1") throw new Error("Expected a temporary server on loopback and a scratch directory.");
const credentials = await readFile(join(directory, "bootstrap"), "utf8");
const owner = /Owner API token\s+(\S+)/.exec(credentials)?.[1];
const runner = /Runner token\s+(\S+)/.exec(credentials)?.[1];
assert(owner && runner, "temporary workspace bootstrap");
const login = await fetch(`${origin}/auth/login`, {
  method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ token: owner }),
});
assert.equal(login.status, 200);
const cookie = login.headers.getSetCookie()[0]?.split(";")[0];
assert(cookie);
const headers = { cookie, [SESSION_KEY_HEADER]: ((await login.json()) as { session_key: string }).session_key };
const metadataUrl = new URL(RUNNER_PACKAGE_PATH, origin);
assert.equal((await fetch(metadataUrl)).status, 401);
const metadata = await fetch(metadataUrl, { headers });
assert.equal(metadata.status, 200);
const target = (await metadata.json()) as RunnerPackageMetadata;
const ci = JSON.parse(await readFile(new URL("../../../build/runner-package/manifest.json", import.meta.url), "utf8"));
assert.deepEqual({ version: target.version, gitSha: target.gitSha, sha256: target.sha256, installScript: target.installScript }, ci);
assert(target.protocols.includes(1));
assert.equal(target.url, `${RUNNER_PACKAGE_PATH}/${ci.sha256}.tgz`);
const url = new URL(target.url, origin);
assert.equal((await fetch(url)).status, 401);
for (const auth of [headers, { authorization: `Bearer ${runner}` }]) {
  const descriptor = await fetch(metadataUrl, { headers: auth });
  assert.equal(descriptor.status, 200);
  assert.deepEqual(await descriptor.json(), target);
  const download = await fetch(url, { headers: auth, redirect: "error" });
  assert.equal(download.status, 200);
  const bytes = new Uint8Array(await download.arrayBuffer());
  assert.equal(createHash("sha256").update(bytes).digest("hex"), ci.sha256);
  if (auth === headers) await writeFile(join(directory, "pier.tgz"), bytes);
}
console.log(`Verified browser and runner downloads for ${target.version}, sha256 ${ci.sha256}`);
