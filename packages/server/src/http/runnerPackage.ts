import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import type { Hono } from "hono";
import { getCookie } from "hono/cookie";

import { RUNNER_PACKAGE_PATH, RUNNER_PROTOCOLS, RUN_ID_HEADER, SESSION_COOKIE, SESSION_KEY_HEADER, type RunnerPackageMetadata } from "@pier/shared/protocol";

import { authenticate, authenticateRunner } from "../auth/tokens.ts";
import { requireOwnPageRead } from "../auth/webLogin.ts";
import { actorOfSession } from "../auth/webSessions.ts";
import type { DbPool } from "../db/client.ts";

export interface RunnerPackage {
  readonly metadata: RunnerPackageMetadata;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

/** Pin the metadata and bytes together for the lifetime of the process. A malformed release fails startup. */
export async function loadRunnerPackage(directory: string): Promise<RunnerPackage> {
  const [manifest, bytes] = await Promise.all([readFile(join(directory, "manifest.json"), "utf8"), readFile(join(directory, "pier.tgz"))]);
  const { version, gitSha, sha256, installScript } = JSON.parse(manifest);
  if (typeof version !== "string" || !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(version)
    || typeof gitSha !== "string" || !/^[a-f0-9]{40}$/.test(gitSha)
    || (installScript !== undefined && typeof installScript !== "boolean")
    || createHash("sha256").update(bytes).digest("hex") !== sha256) {
    throw new Error("Invalid runner package manifest or tarball checksum.");
  }
  // The package is built from the commit this server is, and speaks what its daemon frames say.
  // A package staged before the install script says nothing of it, and cannot be installed by it.
  const metadata = { version, gitSha, sha256, url: `${RUNNER_PACKAGE_PATH}/${sha256}.tgz`, protocols: [...RUNNER_PROTOCOLS], installScript: installScript === true };
  return { metadata, bytes };
}

/** Only these two reads accept a machine's runner credential without an active Run. */
export function serveRunnerPackage<E extends object>(app: Hono<E>, db: DbPool, target: RunnerPackage | undefined): void {
  app.on("GET", [RUNNER_PACKAGE_PATH, `${RUNNER_PACKAGE_PATH}/:file`], async (c) => {
    c.header("Cache-Control", "private, no-store");
    const authorization = c.req.header("authorization");
    let permitted: boolean;
    if (authorization === undefined) {
      const actor = await actorOfSession(db, getCookie(c, SESSION_COOKIE), c.req.header(SESSION_KEY_HEADER));
      permitted = actor?.kind === "human";
      if (permitted) requireOwnPageRead(c);
    } else {
      permitted = c.req.header(RUN_ID_HEADER) === undefined && (
        (await authenticateRunner(db, authorization)) !== undefined || (await authenticate(db, authorization, undefined))?.kind === "human"
      );
    }
    if (!permitted) {
      c.header("WWW-Authenticate", "Bearer");
      return c.json({ error: { code: "UNAUTHENTICATED", message: "Sign in to Pier or use a paired runner." } }, 401);
    }
    const file = c.req.param("file");
    if (target === undefined || (file !== undefined && file !== `${target.metadata.sha256}.tgz`)) {
      return c.json({ error: "no_package" }, 404);
    }
    if (file === undefined) return c.json(target.metadata);
    c.header("Content-Type", "application/gzip");
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Content-Disposition", `attachment; filename="pier-${target.metadata.version}.tgz"`);
    return c.body(target.bytes);
  });
}
