import { describe, expect, it } from "vitest";

import { checkDatabaseIsolation } from "./databaseIsolation.ts";
import { createPgliteDatabase, DEV_DATABASE_URL, localTestServerUrl } from "./testing.ts";

describe("localTestServerUrl", () => {
  it.each([
    DEV_DATABASE_URL,
    "postgres://pier:pier@localhost:5432/pier",
    "postgresql://pier:pier@LOCALHOST/pier",
    "postgres://pier:pier@127.8.9.10:5432/pier",
    "postgres://pier:pier@[::1]:5432/pier",
    "postgres://pier:pier@localhost/pier?host=127.0.0.1",
    "postgres://pier@localhost/pier?host=/var/run/postgresql",
    "postgres://pier@localhost/pier?host=%2Ftmp",
  ])("returns %s unchanged: its server is on this machine", (url) => {
    expect(localTestServerUrl(url)).toBe(url);
  });

  it.each([
    ["a remote host", "postgres://pier:pier@db.example.com:5432/pier", "not this machine"],
    ["a private address", "postgres://pier:pier@10.0.0.5:5432/pier", "not this machine"],
    ["a name that only starts like loopback", "postgres://pier:pier@127.0.0.1.example.com/pier", "not this machine"],
    ["a name that only starts with localhost", "postgres://pier:pier@localhost.example.com/pier", "not this machine"],
    ["an address that is not four octets", "postgres://pier:pier@127.1/pier", "not this machine"],
    ["a host parameter that overrides a local host", "postgres://pier:pier@127.0.0.1/pier?host=db.example.com", "not this machine"],
    ["two host parameters", "postgres://pier:pier@127.0.0.1/pier?host=127.0.0.1&host=db.example.com", "more than one host"],
    ["no host, which pg would take from PGHOST", "postgres:///pier", "no host"],
    ["an empty host parameter", "postgres://pier@localhost/pier?host=", "no host"],
    ["a socket path in place of the host", "postgres://%2Fvar%2Frun%2Fpostgresql/pier", "not this machine"],
    ["another scheme", "mysql://pier:pier@127.0.0.1/pier", "not a postgres:// URL"],
    ["a socket: URL", "socket:/var/run/postgresql?db=pier", "not a postgres:// URL"],
    ["text that is not a URL", "db.example.com:5432/pier", "not a postgres:// URL"],
    ["an empty string", "", "not a URL"],
  ])("refuses %s", (_what, url, why) => {
    expect(() => localTestServerUrl(url)).toThrow(why);
  });

  it("says why and how to start a local server, and leaves the URL out of the message", () => {
    let message = "";
    try {
      localTestServerUrl("postgres://pier:hunter2secret@db.example.com:5432/pier?password=querysecret");
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("create and drop databases");
    expect(message).toContain("docker compose -f deploy/docker-compose.yml up -d --wait");
    expect(message).not.toContain("hunter2secret");
    expect(message).not.toContain("querysecret");
    expect(message).not.toContain("db.example.com");
  });
});

it("keeps each PGlite database's schema, rows and sequences to itself", async () => {
  for (let copy = 0; copy < 2; copy++) {
    const database = await createPgliteDatabase();
    try {
      await checkDatabaseIsolation(database.db);
    } finally {
      await database.close();
    }
  }
}, 30_000);
