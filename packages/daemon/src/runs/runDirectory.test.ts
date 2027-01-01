import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { prepareRunDirectory, runEnvironment, writeRunAuthorization } from "./runDirectory.ts";

const run = promisify(execFile);
const RUN_ID = "5e000000-0000-4000-8000-000000000001";

let home: string;
let cliEntry: string;
beforeAll(async () => {
  // A directory name with a space and a quote, as a home directory may have.
  home = await mkdtemp(join(tmpdir(), "pier it's home "));
  cliEntry = join(home, "fake-pier.js");
  await writeFile(cliEntry, 'console.log("pier ran with", JSON.stringify(process.argv.slice(2)));\n');
});
afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});

const environmentFor = (directory: string, base: NodeJS.ProcessEnv = { PATH: process.env.PATH }) =>
  runEnvironment(base, { runId: RUN_ID, directory, agentDir: "/home/me/.pier/agents/scout", proxyUrl: "http://127.0.0.1:4100" });

describe("a Run's pier command", () => {
  it("is the first pier on the Run's PATH and passes its arguments through untouched", async () => {
    const directory = await prepareRunDirectory({ pierHome: home, runId: RUN_ID, cliEntry });

    const { stdout } = await run("sh", ["-c", 'pier send "#general" "it\'s  done" --force'], {
      env: environmentFor(directory),
    });

    expect(directory).toBe(join(home, "runs", RUN_ID));
    expect(stdout.trim()).toBe('pier ran with ["send","#general","it\'s  done","--force"]');
  });

  it.each([
    ["another Run's id", { PIER_RUN_ID: "5e000000-0000-4000-8000-000000000002" }],
    ["no Run id", { PIER_RUN_ID: undefined }],
  ])("refuses to run with %s in the environment", async (_name, override) => {
    const directory = await prepareRunDirectory({ pierHome: home, runId: RUN_ID, cliEntry });

    const refused = await run("pier", ["inbox"], { env: { ...environmentFor(directory), ...override } }).catch(
      (error: { code: number; stdout: string; stderr: string }) => error,
    );

    expect(refused).toMatchObject({ code: 1, stdout: "" });
    expect(refused.stderr).toContain(`belongs to Run ${RUN_ID}`);
  });

  it("is not written for something that is not a Run id", async () => {
    await expect(prepareRunDirectory({ pierHome: home, runId: "../../etc", cliEntry })).rejects.toThrow("not a Run id");
  });
});

describe("a Run's key", () => {
  it("is this user's alone, whatever was in its place, and is the line that curl sends", async () => {
    const directory = await prepareRunDirectory({ pierHome: home, runId: RUN_ID, cliEntry });
    const path = join(directory, "authorization");
    await writeFile(path, "left by something else\n", { mode: 0o644 });
    await writeRunAuthorization(directory, "made-up-for-this-test");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect((await stat(directory)).mode & 0o777).toBe(0o700);
    expect(await readFile(path, "utf8")).toBe("Authorization: Bearer made-up-for-this-test\n");
  });
});

describe("a Run's environment", () => {
  const base = {
    PATH: "/usr/bin:/bin",
    HOME: "/home/someone",
    SSH_AUTH_SOCK: "/tmp/agent.sock",
    PIER_TOKEN: "pier_usr_the-owners",
    PIER_URL: "https://pier.example",
    PIER_RUNNER_TOKEN: "pier_rnr_the-daemons",
    PIER_RUN_ID: "an-enclosing-run",
    NO_PROXY: "internal.example, 127.0.0.1",
    no_proxy: "other.example",
    HTTPS_PROXY: "http://corp-proxy:3128",
  };

  it("keeps the host's toolchain and logins and drops every Pier credential it inherited", () => {
    const env = environmentFor("/pier/runs/x", base);

    expect(env).toMatchObject({ HOME: "/home/someone", SSH_AUTH_SOCK: "/tmp/agent.sock", HTTPS_PROXY: base.HTTPS_PROXY });
    expect(Object.keys(env).filter((name) => name.startsWith("PIER_")).toSorted()).toEqual([
      "PIER_AGENT_DIR",
      "PIER_PROXY_URL",
      "PIER_RUN_ID",
      "PIER_STATE_DIR",
    ]);
    expect(Object.values(env).join("\n")).not.toMatch(/the-owners|the-daemons|pier\.example|an-enclosing-run/);
    expect(env).toMatchObject({
      PIER_RUN_ID: RUN_ID,
      PIER_STATE_DIR: "/pier/runs/x",
      PIER_AGENT_DIR: "/home/me/.pier/agents/scout",
      PATH: "/pier/runs/x/bin:/usr/bin:/bin",
    });
  });

  it("keeps loopback traffic away from any HTTP proxy, in both spellings of the variable", () => {
    const env = environmentFor("/pier/runs/x", base);

    expect(env.NO_PROXY).toBe("internal.example,127.0.0.1,other.example,localhost,::1");
    expect(env.no_proxy).toBe(env.NO_PROXY);
    expect(environmentFor("/pier/runs/x", { PATH: "/bin" }).NO_PROXY).toBe("127.0.0.1,localhost,::1");
  });
});
