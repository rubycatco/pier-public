/**
 * Sets the Node.js that install.sh fetches for computers without Node.js 24 or later: the newest 24.x on nodejs.org,
 * with each platform's digest from its SHASUMS256.txt. Run it, read the diff, and commit it:
 *
 *   node packages/server/scripts/pin-node.ts [24.x.y]
 */
import { readFile, writeFile } from "node:fs/promises";

const script = new URL("../src/install/install.sh", import.meta.url);
const wanted = process.argv[2];
const base = wanted === undefined ? "https://nodejs.org/dist/latest-v24.x" : `https://nodejs.org/dist/v${wanted}`;
const response = await fetch(`${base}/SHASUMS256.txt`);
if (!response.ok) throw new Error(`${base}/SHASUMS256.txt: ${response.status}`);
const sums = await response.text();

let text = await readFile(script, "utf8");
let version: string | undefined;
for (const [os, arch] of [["darwin", "arm64"], ["darwin", "x64"], ["linux", "arm64"], ["linux", "x64"]] as const) {
  const match = new RegExp(`^([0-9a-f]{64})  node-v(24\\.\\d+\\.\\d+)-${os}-${arch}\\.tar\\.gz$`, "m").exec(sums);
  if (match === null) throw new Error(`${base} has no ${os}-${arch} tarball of Node.js 24.`);
  version ??= match[2];
  if (match[2] !== version) throw new Error(`${base} lists more than one version.`);
  text = text.replace(new RegExp(`^NODE_SHA256_${os}_${arch}='[0-9a-f]{64}'$`, "m"), `NODE_SHA256_${os}_${arch}='${match[1]}'`);
}
text = text.replace(/^NODE_VERSION='[^']*'$/m, `NODE_VERSION='${version}'`);
await writeFile(script, text);
console.log(`install.sh fetches Node.js ${version}.`);
