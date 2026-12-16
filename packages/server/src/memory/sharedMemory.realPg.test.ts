import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";

import { readEmailLink, signEmailLink } from "../auth/emailLinks.ts";
import { hashToken } from "../auth/tokens.ts";
import { base32Encode, stepAt, totpCode } from "../auth/totp.ts";
import { startCheckedSession } from "../auth/twoFactor.ts";
import { encryptSecret } from "../auth/twoFactorKey.ts";
import { actors } from "../db/schema.ts";
import { createRealPgDatabase, seedWorkspace } from "../db/testing.ts";
import { checkout, gitBytes } from "./sharedMemory.ts";
import { storage } from "./storage.ts";
import { inventory, transfer } from "./transfer.ts";

const main = fileURLToPath(new URL("../main.ts", import.meta.url));
const run = promisify(execFile);
const wrong = Buffer.alloc(32, 2).toString("base64url");

it("moves a local key, login and email links and recovers offline even when the shared key is lost", async () => {
  const pg = await createRealPgDatabase();
  const data = await mkdtemp(join(tmpdir(), "pier-transfer-"));
  try {
    const { db } = pg.connect();
    const { ownerId, owner } = await db.transaction(seedWorkspace);
    await mkdir(join(data, "memory"));
    const local = await storage(db, data, undefined);
    const link = await signEmailLink(local.twoFactorKey, { actorId: ownerId, purpose: "reset", version: 0 });
    const key = await local.twoFactorKey.readOrCreate();
    const value = key.toString("base64url");
    const secret = Buffer.alloc(20, 8);
    await db.update(actors).set({ totpSecret: encryptSecret(key, ownerId, base32Encode(secret)), recoveryCodeHashes: [] }).where(eq(actors.id, ownerId));
    const manifest = await inventory(data);
    await expect(transfer(db, "import", data, value, "wrong")).rejects.toThrow("inventory");
    await rm(join(data, "two-factor.key"));
    await expect(transfer(db, "import", data, wrong, manifest)).rejects.toThrow("two-factor");
    await transfer(db, "import", data, value, manifest);
    for (const bad of [undefined, "", wrong]) await expect(storage(db, data, bad)).rejects.toThrow("PIER_SHARED_KEY");
    for (const offset of [0, 30_000]) {
      const other = await storage(pg.connect().db, data, value);
      expect(await readEmailLink(other.twoFactorKey, "reset", link)).toMatchObject({ actorId: ownerId });
      const now = new Date(Date.now() + offset);
      const login = await startCheckedSession(db, {
        actorId: ownerId, firstFactor: { authHash: hashToken(owner.token) }, code: totpCode(secret, stepAt(now)), key: other.twoFactorKey,
      }, now);
      expect(login.kind).toBe("session");
    }
    await expect(transfer(db, "rekey", data, wrong)).rejects.toThrow("two-factor");
    await run(process.execPath, [main, "two-factor", "off", owner.handle], { env: { DATABASE_URL: pg.url, PATH: process.env.PATH } });
    await transfer(db, "rekey", data, wrong);
    expect(await readEmailLink((await storage(db, data, wrong)).twoFactorKey, "reset", link)).toBeUndefined();
  } finally {
    await pg.drop();
    await rm(data, { recursive: true, force: true });
  }
}, 30_000);

async function machine(url: string, data: string) {
  await mkdir(data);
  const child = spawn(process.execPath, [main], {
    env: { PATH: process.env.PATH, HOME: data, TMPDIR: data, PORT: "0", DATABASE_URL: url, PIER_SHARED_KEY: wrong, PIER_DATA_DIR: data },
  });
  let errors = "";
  child.stderr.on("data", (chunk) => { errors += String(chunk); });
  const address = await new Promise<string>((resolve, reject) => {
    child.once("exit", () => reject(new Error(errors)));
    child.stdout.on("data", (chunk) => {
      const found = /listening on (http:\/\/[^\s]+)/.exec(String(chunk));
      if (found?.[1]) resolve(found[1]);
    });
  });
  return { address, async stop() {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const done = once(child, "exit");
    child.kill("SIGKILL");
    await done;
  } };
}

it("serves alternating Git requests across processes and survives failed writes, lost replies and disk loss", async () => {
  const pg = await createRealPgDatabase();
  const data = await mkdtemp(join(tmpdir(), "pier-shared-"));
  const machines: Awaited<ReturnType<typeof machine>>[] = [];
  let next = 0;
  let drop = false;
  const proxy = createServer((req, res) => {
    const target = machines[next++ % 2]!;
    const upstream = request(target.address + req.url, { method: req.method, headers: req.headers }, (reply) => {
      if (drop && req.url?.endsWith("/git-receive-pack")) {
        reply.resume();
        res.destroy();
        return;
      }
      res.writeHead(reply.statusCode!, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  try {
    const { db } = pg.connect();
    const { agentId, agent, owner } = await db.transaction(seedWorkspace);
    await mkdir(join(data, "memory"));
    await transfer(db, "import", data, wrong, await inventory(data));
    const git = async (cwd: string, ...args: string[]) => {
      const { stdout } = await run("git", [
        "-c", "http.proxy=", "-c", "http.extraHeader=Authorization: Bearer " + owner.token,
        "-c", "user.name=Test", "-c", "user.email=test@example.invalid", ...args,
      ], {
        cwd, timeout: 20_000,
        env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" },
      });
      return stdout.trim();
    };
    const path = "/git/memory/" + agent.handle + ".git";
    for (const name of ["one", "two"]) machines.push(await machine(pg.url, join(data, name)));
    proxy.listen(0, "127.0.0.1");
    await once(proxy, "listening");
    const url = "http://127.0.0.1:" + (proxy.address() as AddressInfo).port + path;
    const work = join(data, "work");
    await git(data, "clone", url, work);
    await git(work, "checkout", "-B", "main");
    await writeFile(join(work, "MEMORY.md"), "first");
    await git(work, "add", ".");
    await git(work, "commit", "-m", "first");
    const first = await git(work, "rev-parse", "HEAD");
    const copies = await Promise.all([checkout(db, agentId), checkout(pg.connect().db, agentId)]);
    try {
      for (const [index, copy] of copies.entries()) await gitBytes(copy.directory, "fetch", work, "main:refs/heads/side" + index);
      expect((await Promise.all(copies.map((copy) => copy.publish()))).toSorted()).toEqual([false, true]);
    } finally {
      await Promise.all(copies.map((copy) => copy.dispose()));
    }
    const stale = await checkout(db, agentId);
    const push = () => git(work, "push", "origin", "main");
    try {
      await push();
      await gitBytes(stale.directory, "fetch", work, "main:refs/heads/stale");
      expect(await stale.publish()).toBe(false);
    } finally {
      await stale.dispose();
    }
    await git(work, "commit", "--allow-empty", "-m", "next");
    const head = await git(work, "rev-parse", "HEAD");
    await db.execute(sql`alter table memory_bundles add constraint refuse check (false) not valid`);
    await expect(push()).rejects.toThrow();
    expect(await git(work, "ls-remote", url, "main")).toContain(first);
    await db.execute(sql`alter table memory_bundles drop constraint refuse`);
    drop = true;
    await expect(push()).rejects.toThrow();
    drop = false;
    expect(await git(work, "ls-remote", url, "main")).toContain(head);
    await push();
    await git(data, "clone", url, "reader");
    expect(await git(join(data, "reader"), "rev-parse", "HEAD")).toBe(head);
    await expect(git(work, "push", "--force", "origin", first + ":main")).rejects.toThrow();
    await expect(git(work, "push", "origin", ":main")).rejects.toThrow();
    for (const server of machines) {
      const response = await fetch(server.address + "/api/agents/" + agent.handle + "/memory", { headers: { authorization: "Bearer " + owner.token } });
      expect(await response.json()).toMatchObject({ rev: head });
    }
    await machines[0]!.stop();
    await rm(join(data, "one"), { recursive: true, force: true });
    const survivor = machines[1]!.address + path;
    await git(data, "clone", survivor, "after-loss");
    expect(await git(join(data, "after-loss"), "rev-parse", "HEAD")).toBe(head);
    await git(work, "commit", "--allow-empty", "-m", "survivor");
    await git(work, "push", survivor, "main");
    await git(join(data, "after-loss"), "fetch", survivor, "main");
    expect(await git(join(data, "after-loss"), "rev-parse", "FETCH_HEAD")).toBe(await git(work, "rev-parse", "HEAD"));
    await machines[1]!.stop();
    const out = join(data, "out");
    await transfer(db, "export", out, wrong);
    const exported = join(out, "memory", agentId + ".git");
    expect(await git(exported, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
    for (const option of ["denyDeletes", "denyNonFastForwards"]) expect(await git(exported, "config", "receive." + option)).toBe("true");
    const manifest = await inventory(out);
    expect(manifest).toContain("refs/heads/side");
    await git(exported, "config", "receive.denyDeletes", "false");
    await expect(transfer(db, "finish", out, wrong)).rejects.toThrow("push protection");
    await git(exported, "config", "receive.denyDeletes", "true");
    await transfer(db, "finish", out, wrong);
    await expect(transfer(db, "import", data, wrong, manifest)).rejects.toThrow("inventory");
    await transfer(db, "import", out, wrong, manifest);
    await transfer(db, "export", join(data, "again"), wrong);
    expect(await inventory(join(data, "again"))).toBe(manifest);
  } finally {
    proxy.close();
    await Promise.all(machines.map((server) => server.stop()));
    await pg.drop();
    await rm(data, { recursive: true, force: true });
  }
}, 60_000);
