import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { RunnerPackage } from "../http/runnerPackage.ts";
import { installUnavailable, renderInstallScript, serveInstallScript } from "./installScript.ts";

const run = promisify(execFile);

const SHA = "f".repeat(64);
const offered = (installScript: boolean, version = "0.2.0"): RunnerPackage => ({
  metadata: { version, gitSha: "a".repeat(40), sha256: SHA, url: `/api/runner/package/${SHA}.tgz`, protocols: [1], installScript },
  bytes: new Uint8Array(),
});

let scratch: string;
beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), "pier-install-script-"));
});
afterEach(async () => {
  await rm(scratch, { recursive: true, force: true });
});

/** Runs a rendered script as `curl … | sh -s -- <args>` does, with a home of its own. */
async function pipeToSh(script: string, ...args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const file = join(scratch, "install.sh");
  await writeFile(file, script);
  try {
    const { stdout, stderr } = await run("sh", ["-c", 'sh -s -- "$@" < "$0"', file, ...args], {
      env: { PATH: process.env.PATH ?? "", HOME: scratch, PIER_HOME: join(scratch, ".pier") },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr };
  }
}

describe("the install script", () => {
  it("has the package the server offers written in, and nothing left to fill", async () => {
    const script = renderInstallScript(offered(true));
    expect(script).toContain("PIER_PACKAGE_VERSION='0.2.0'");
    expect(script).toContain(`PIER_PACKAGE_SHA256='${SHA}'`);
    expect(script).toContain("PIER_UNAVAILABLE=''");
    expect(script).not.toMatch(/\{\{[A-Z_]+\}\}/);
    await writeFile(join(scratch, "install.sh"), script);
    await run("sh", ["-n", join(scratch, "install.sh")]);
  });

  it("names a fixed Node.js and a digest for each platform it fetches it for", () => {
    const script = renderInstallScript(offered(true));
    expect(script).toMatch(/^NODE_VERSION='24\.\d+\.\d+'$/m);
    for (const platform of ["darwin_arm64", "darwin_x64", "linux_arm64", "linux_x64"]) {
      expect(script).toMatch(new RegExp(`^NODE_SHA256_${platform}='[0-9a-f]{64}'$`, "m"));
    }
  });

  it("says, before it changes anything, that there is no package, or one too old for it", async () => {
    expect(installUnavailable(undefined)).toMatch(/offers no runner package.*Quick start/);
    expect(installUnavailable(offered(false, "0.1.0"))).toMatch(/runner package 0\.1\.0, which this script cannot install.*by hand/);
    expect(installUnavailable(offered(true))).toBeUndefined();

    for (const target of [undefined, offered(false, "0.1.0")]) {
      const result = await pipeToSh(renderInstallScript(target), "https://pier.example");
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(`pier install: ${installUnavailable(target)}`);
      expect(result.stdout).toBe("");
    }
  });

  it("takes the server only as an https origin, or plain http on this computer, and asks for one", async () => {
    const script = renderInstallScript(offered(true));
    expect((await pipeToSh(script)).stderr).toContain("Name the server");
    for (const server of ["http://pier.example", "https://pier.example/path", "https://pier.example;touch x", "https://user@pier.example", "ftp://pier.example"]) {
      const result = await pipeToSh(script, server);
      expect(result.code, server).toBe(1);
      expect(result.stderr, server).toContain("is not the address of a Pier server");
    }
  });

  it("refuses a value that could end its quotes", () => {
    expect(() => renderInstallScript(offered(true, "0.2.0'; rm -rf ~; '"))).toThrow(/cannot go into the install script/);
  });

  it("is served to anyone, as text that is not cached", async () => {
    const app = new Hono();
    serveInstallScript(app, offered(true));
    const response = await app.request("/install.sh");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toBe(renderInstallScript(offered(true)));
  });
});
