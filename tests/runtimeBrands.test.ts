/**
 * Keeps the browser's vendored runtime brand assets byte-for-byte identical to the
 * daemon's installed `@botiverse/oar` package without widening the OAR import
 * boundary in `tests/architecture.test.ts`.
 */

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { AGENT_RUNTIMES } from "../packages/shared/src/protocol/index.ts";

const daemonRequire = createRequire(new URL("../packages/daemon/package.json", import.meta.url));
const webBrandsDir = new URL("../packages/web/src/agents/brands/", import.meta.url);

const VENDORED_FILES = [
  "claude.svg",
  "codex-on-light.svg",
  "codex-on-dark.svg",
  "antigravity.svg",
  "pi.svg",
  "kimi-on-light.svg",
  "kimi-on-dark.svg",
  "dsh-on-light.svg",
  "dsh-on-dark.svg",
  "minimax-code.svg",
  "grok-on-light.svg",
  "grok-on-dark.svg",
  "NOTICE.md",
] as const;

const RUNTIME_ASSET_FILES = {
  claude: ["claude.svg"],
  codex: ["codex-on-light.svg", "codex-on-dark.svg"],
  antigravity: ["antigravity.svg"],
  pi: ["pi.svg"],
  kimi: ["kimi-on-light.svg", "kimi-on-dark.svg"],
  dsh: ["dsh-on-light.svg", "dsh-on-dark.svg"],
  "minimax-code": ["minimax-code.svg"],
  grok: ["grok-on-light.svg", "grok-on-dark.svg"],
} as const satisfies Readonly<Record<(typeof AGENT_RUNTIMES)[number], readonly (typeof VENDORED_FILES)[number][]>>;

describe("vendored runtime brand assets", () => {
  it("covers every runtime in AGENT_RUNTIMES", () => {
    expect(Object.keys(RUNTIME_ASSET_FILES).toSorted()).toEqual([...AGENT_RUNTIMES].toSorted());
  });

  it.each(VENDORED_FILES)("matches installed @botiverse/oar assets/brands/%s byte-for-byte", (file) => {
    const upstreamPath = daemonRequire.resolve(`@botiverse/oar/assets/brands/${file}`);
    const vendoredPath = fileURLToPath(new URL(file, webBrandsDir));
    expect(readFileSync(vendoredPath, "utf8")).toBe(readFileSync(upstreamPath, "utf8"));
  });
});
