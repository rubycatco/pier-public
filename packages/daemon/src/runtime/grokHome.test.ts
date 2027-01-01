import { access, appendFile, chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { grokRuntime } from "@botiverse/oar/runtimes/grok";
import { scriptedRuntime, type ScriptedTurn } from "@botiverse/oar/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { grokEnv, grokHome, grokSignInEndsEarly, inPiersGrokHome, prepareGrokHome } from "./grokHome.ts";
import { loadRuntimeDriver, oarDriver } from "./oarAdapter.ts";
import type { OpenSessionOptions, RuntimeDriver } from "./runtimeSession.ts";

let pierHome: string;
beforeEach(async () => {
  pierHome = await mkdtemp(join(tmpdir(), "pier-grok-"));
});
afterEach(() => rm(pierHome, { recursive: true, force: true }));

const configPath = (): string => join(grokHome(pierHome), "config.toml");
const config = (): Promise<string> => readFile(configPath(), "utf8");
const IMPORTED = /^\[claude_compat\]\nimported = true$/mu;

type Runtime = ReturnType<typeof scriptedRuntime>;
type AuthStatus = Awaited<ReturnType<NonNullable<Runtime["authStatus"]>>>;
type Env = Readonly<Record<string, string | null | undefined>> | undefined;

const OPTIONS: OpenSessionOptions = { cwd: process.cwd(), env: { PIER_RUN_ID: "run", GROK_HOME: "/the/owner/s" }, systemPrompt: "You are an agent in Pier." };

/** Opens a session, has it do one turn, and ends it. Returns its id. */
async function oneTurn(driver: RuntimeDriver, options: OpenSessionOptions = OPTIONS): Promise<string> {
  const ended = Promise.withResolvers<void>();
  const session = await driver.open(options, (event) => {
    if (event.kind === "turn_ended") ended.resolve();
  });
  await session.prompt("hello");
  await ended.promise;
  await session.dispose();
  return session.id;
}

describe("what Grok's processes are given", () => {
  it("is a home of Pier's, the owner's own sign-in, and nothing of what they set up for Claude Code and Cursor", () => {
    const env = grokEnv("/pier", {});
    expect(env).toMatchObject({
      GROK_HOME: "/pier/runtimes/grok",
      GROK_AUTH_PATH: join(homedir(), ".grok", "auth.json"),
      GROK_CONFIG: null,
      GROK_CONFIG_PATH: null,
      GROK_ASK_USER_QUESTION: "0",
      GROK_FEEDBACK_ENABLED: "0",
      GROK_MEMORY: "0",
      GROK_MANAGED_MCPS_ENABLED: "0",
      GROK_MANAGED_MCP_GATEWAY_TOOLS_ENABLED: "0",
      GROK_DISABLE_AUTOUPDATER: "1",
    });
    for (const vendor of ["CLAUDE", "CURSOR"]) for (const part of ["RULES", "AGENTS", "MCPS", "HOOKS"]) expect(env[`GROK_${vendor}_${part}_ENABLED`]).toBe("0");
  });

  it("follows a Grok home or a sign-in file the owner moved", () => {
    expect(grokEnv("/pier", { GROK_HOME: "/elsewhere" }).GROK_AUTH_PATH).toBe("/elsewhere/auth.json");
    expect(grokEnv("/pier", { GROK_HOME: "/elsewhere", GROK_AUTH_PATH: "/kept/login.json" }).GROK_AUTH_PATH).toBe("/kept/login.json");
  });

  it("is the same for the check of the installation, the models, the usage, a sign-in and a session", async () => {
    const seen: Record<string, Env> = {};
    const runtime: Runtime = {
      ...scriptedRuntime({ id: "grok", turn: (turn) => void (seen.session = turn.options.env) }),
      installation: async (options) => {
        seen.installation = options?.env;
        return { kind: "available", via: "executable", command: "/nowhere/grok", version: "1.0.116" };
      },
      authStatus: async (_installation, options) => {
        seen.authStatus = options?.env;
        return { kind: "unknown" };
      },
      listModels: async (_installation, options) => {
        seen.listModels = options?.env;
        return { kind: "ok", models: [] };
      },
      accountUsage: async (_installation, options) => {
        seen.accountUsage = options?.env;
        return { kind: "unsupported", reason: "quota_unavailable" };
      },
      login: async (_installation, _interaction, options) => {
        seen.login = options?.env;
        return { kind: "logged_in" };
      },
    };
    const driver = oarDriver(inPiersGrokHome(runtime, pierHome));

    await driver.listModels?.(process.cwd());
    await driver.accountUsage?.({ timeoutMs: 1_000 });
    expect(await driver.signIn?.({ signal: new AbortController().signal, onCode: () => {}, onNote: () => {} })).toEqual({ outcome: "signed_in" });
    await oneTurn(driver);

    expect(Object.keys(seen).toSorted()).toEqual(["accountUsage", "authStatus", "installation", "listModels", "login", "session"]);
    for (const env of Object.values(seen)) expect(env).toMatchObject(grokEnv(pierHome));
    expect(seen.session).toMatchObject({ PIER_RUN_ID: "run" });

    // What a listing is given besides reaches the check of the sign-in too: that one starts Grok first, and so renews it.
    await driver.listModels?.(process.cwd(), grokSignInEndsEarly(1_800_001));
    for (const env of [seen.authStatus, seen.listModels]) expect(env).toMatchObject({ ...grokEnv(pierHome), GROK_AUTH_EARLY_INVALIDATION_SECS: "1801" });
  });
});

/** What Pier's list says of a Grok that lists a model, and says `status` of its sign-in, and `then` when asked again. */
const listedBy = (status: AuthStatus, then = status) => {
  const says = [status];
  const runtime: Runtime = {
    ...scriptedRuntime({ id: "grok", turn: () => {} }),
    installation: async () => ({ kind: "available", via: "executable", command: "/nowhere/grok", version: "1.0.116" }),
    authStatus: async () => says.pop() ?? then,
    listModels: async () => ({ kind: "ok", models: [{ id: "grok-4.6" }] }),
  };
  return oarDriver(inPiersGrokHome(runtime, pierHome)).listModels?.(process.cwd());
};

describe("the models of a Grok", () => {
  it("are none while it is signed in nowhere, though Grok lists some, so that the computer is given no work for it", async () => {
    expect(await listedBy({ kind: "logged_out", source: "grok models" })).toEqual({ status: "unavailable", reason: "It is not logged in on this computer.", signed_out: true });
  });

  it("are Grok's own when it has just renewed its sign-in, which it calls signed out that once", async () => {
    expect(await listedBy({ kind: "logged_out", source: "grok models" }, { kind: "logged_in", source: "grok models" })).toMatchObject({ status: "ok", models: [{ id: "grok-4.6" }] });
  });

  it("are Grok's own when it is signed in, or does not say, as with an API key", async () => {
    for (const status of [{ kind: "logged_in", source: "grok models" }, { kind: "unknown", detail: "neither" }] satisfies AuthStatus[]) expect(await listedBy(status)).toMatchObject({ status: "ok", models: [{ id: "grok-4.6" }] });
  });
});

describe("Pier's Grok home", () => {
  it("is made once Grok is found, with the config that leaves the owner's Claude Code plugins out", async () => {
    const found: Runtime = { ...scriptedRuntime({ id: "grok", turn: () => {} }), installation: async () => ({ kind: "available", via: "executable", command: "/nowhere/grok", version: "1.0.116" }) };
    await inPiersGrokHome(found, pierHome).installation?.();
    expect(await config()).toMatch(IMPORTED);
    expect((await stat(grokHome(pierHome))).mode & 0o777).toBe(0o700);
  });

  it("is not made on a computer without Grok", async () => {
    const missing: Runtime = { ...scriptedRuntime({ id: "grok", turn: () => {} }), installation: async () => ({ kind: "not_found" }) };
    expect(await inPiersGrokHome(missing, pierHome).installation?.()).toEqual({ kind: "not_found" });
    await expect(access(grokHome(pierHome))).rejects.toThrow("ENOENT");
  });

  it("keeps what Grok added to the config, and puts back what a changed one lost", async () => {
    await prepareGrokHome(pierHome);
    await appendFile(configPath(), "\n[marketplace]\ndefault_skills_installs_purged = true\n");
    const added = await config();
    await prepareGrokHome(pierHome);
    expect(await config()).toBe(added);

    for (const changed of ["", "[claude_compat]\nimported = false\n", "[claude_compat]\n[other]\nimported = true\n", "# imported = true\n[claude_compat]\n"]) {
      await writeFile(configPath(), changed);
      await prepareGrokHome(pierHome);
      expect(await config()).toMatch(IMPORTED);
    }
  });

  it("is written whole when several Runs start at once, and leaves nothing else behind", async () => {
    await Promise.all(Array.from({ length: 8 }, () => prepareGrokHome(pierHome)));
    expect(await config()).toMatch(IMPORTED);
    expect(await readdir(grokHome(pierHome))).toEqual(["config.toml"]);
  });

  it("starts no session when the config cannot be written", async () => {
    await mkdir(configPath(), { recursive: true });
    let started = false;
    const runtime: Runtime = {
      ...scriptedRuntime({ id: "grok", turn: () => void (started = true) }),
      installation: async () => ({ kind: "available", via: "executable", command: "/nowhere/grok", version: "1.0.116" }),
    };
    await expect(oarDriver(inPiersGrokHome(runtime, pierHome)).open(OPTIONS, () => {})).rejects.toThrow("EISDIR");
    expect(started).toBe(false);
  });
});

describe("a Grok session", () => {
  it("gets Pier's instructions when it is new, none on a resume, and no option OAR refuses for Grok", async () => {
    const seen: ScriptedTurn["options"][] = [];
    const { refusedSessionOptions } = grokRuntime;
    const runtime: Runtime = { ...scriptedRuntime({ id: "grok", turn: (turn) => void seen.push(turn.options) }), ...(refusedSessionOptions === undefined ? {} : { refusedSessionOptions }) };
    const driver = oarDriver(inPiersGrokHome(runtime, pierHome));

    const id = await oneTurn(driver);
    await oneTurn(driver, { ...OPTIONS, resume: id });

    expect(seen).toHaveLength(2);
    expect(seen[0]?.appendSystemPrompt).toBe(OPTIONS.systemPrompt);
    expect(seen[1]?.resume).toBe(id);
    expect(seen[1]).not.toHaveProperty("appendSystemPrompt");
    for (const options of seen) for (const refused of Object.keys(refusedSessionOptions ?? {})) expect(options).not.toHaveProperty(refused);
  });
});

/** A `grok` that signs in as 1.0.116 did on macOS, once `<directory>/confirmed` is there, and notes the home and the sign-in file it was given. */
const FAKE_GROK = `#!/bin/sh
here="$(dirname "$0")"
case "$*" in
  --version) echo "grok 1.0.116 (0000000000)" ;;
  "agent stdio --help") echo "Usage: grok agent stdio [OPTIONS]" ;;
  models) if [ -e "$here/confirmed" ]; then echo "You are logged in with grok.com."; else echo "You are not authenticated."; fi ;;
  "login --device-auth")
    echo "$GROK_HOME $GROK_AUTH_PATH" > "$here/given"
    printf '\\nTo sign in, open this URL in your browser:\\n\\n  https://accounts.x.ai/oauth2/device?user_code=WXYZ-1234\\n\\n'
    printf 'Confirm this code in your browser:\\nWXYZ-1234\\n\\nWaiting for authorization...\\n'
    while [ ! -e "$here/confirmed" ]; do sleep 0.05; done ;;
  *) exit 2 ;;
esac
`;

describe.skipIf(process.platform === "win32")("signing Grok in by a code", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("passes the code on, and signs in the owner's own Grok from Pier's home", async () => {
    const grok = join(pierHome, "grok");
    await writeFile(grok, FAKE_GROK);
    await chmod(grok, 0o755);
    vi.stubEnv("OAR_GROK_BIN", grok);
    vi.stubEnv("GROK_AUTH_PATH", "/the/owner/s/auth.json");
    const driver = await loadRuntimeDriver("grok", pierHome);
    const code = Promise.withResolvers<unknown>();

    const signedIn = driver.signIn?.({ signal: new AbortController().signal, onCode: code.resolve, onNote: () => {} });
    expect(await code.promise).toEqual({ userCode: "WXYZ-1234", verificationUrl: "https://accounts.x.ai/oauth2/device?user_code=WXYZ-1234" });
    await writeFile(join(pierHome, "confirmed"), "");

    expect(await signedIn).toEqual({ outcome: "signed_in" });
    expect(await readFile(join(pierHome, "given"), "utf8")).toBe(`${grokHome(pierHome)} /the/owner/s/auth.json\n`);
  });
});
