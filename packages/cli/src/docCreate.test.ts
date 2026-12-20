import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";

import { afterAll, describe, expect, it } from "vitest";

import type { Client } from "./api.ts";
import { DOC_HELP, docCommand } from "./doc.ts";

const fail = (): never => {
  throw new Error("not used");
};

const scratch = mkdtempSync(join(tmpdir(), "pier-doc-create-test-"));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

function creating(stdin: AsyncIterable<Buffer | string> & { readonly isTTY?: boolean }) {
  const sent: { path: string; body: unknown }[] = [];
  const shown: string[] = [];
  const doc = {
    ref: "D-42",
    title: "Release plan",
    folder: null,
    status: "working",
    version: 1,
    settled_version: null,
    open_comments: 0,
    home: null,
    created_at: "2026-12-19T14:00:00Z",
    updated_at: "2026-12-19T14:00:00Z",
  };
  const client: Client = {
    get: fail,
    put: fail,
    patch: fail,
    delete: fail,
    upload: fail,
    download: fail,
    post: <T>(path: string, body: unknown): Promise<T> => {
      sent.push({ path, body });
      return Promise.resolve({ doc } as T);
    },
  };
  const context = {
    client,
    env: {},
    stdin,
    show: <T>(response: T, asText: (response: T) => string) => void shown.push(asText(response)),
  };
  return { sent, shown, context };
}

function piped(text: string): AsyncIterable<Buffer> {
  return Readable.from([Buffer.from(text, "utf8")]);
}

function ttyInput(): AsyncIterable<Buffer> & { readonly isTTY: true } {
  return {
    isTTY: true,
    [Symbol.asyncIterator](): AsyncIterator<Buffer> {
      throw new Error("TTY standard input should not be consumed.");
    },
  };
}

describe("pier doc create --file", () => {
  it("reads the initial text from standard input when --file - is passed, matching omitted --file", async () => {
    const withDash = creating(piped("# Release plan\n\nShip on Friday.\n"));
    const exitDash = await docCommand(withDash.context, ["create", "Release", "plan", "--file", "-"]);

    const omitted = creating(piped("# Release plan\n\nShip on Friday.\n"));
    const exitOmitted = await docCommand(omitted.context, ["create", "Release", "plan"]);

    expect(exitDash).toBe(0);
    expect(exitOmitted).toBe(0);
    expect(withDash.sent).toEqual([
      {
        path: "/api/docs",
        body: { title: "Release plan", content: "# Release plan\n\nShip on Friday.\n" },
      },
    ]);
    expect(withDash.sent).toEqual(omitted.sent);
    expect(withDash.shown[0]).toContain("Created D-42  Release plan");
  });

  it("creates an empty Doc without reading standard input when stdin is a TTY, even with --file -", async () => {
    const { sent, context } = creating(ttyInput());
    const code = await docCommand(context, ["create", "Scratchpad", "--file", "-"]);

    expect(code).toBe(0);
    expect(sent).toEqual([{ path: "/api/docs", body: { title: "Scratchpad", content: "" } }]);
  });

  it("reads from a local file path when --file names a file rather than -", async () => {
    const path = join(scratch, "initial.md");
    writeFileSync(path, "# From disk\n\nKeep as written.\n", "utf8");

    const { sent, context } = creating(piped("ignored piped input\n"));
    const code = await docCommand(context, ["create", "From disk", "--file", path]);

    expect(code).toBe(0);
    expect(sent).toEqual([
      {
        path: "/api/docs",
        body: { title: "From disk", content: "# From disk\n\nKeep as written.\n" },
      },
    ]);
  });

  it("documents --file <path|-> for create in pier doc --help", () => {
    const createBlock = DOC_HELP.slice(DOC_HELP.indexOf("  create <title...>"), DOC_HELP.indexOf("  list [folder]"));
    expect(createBlock).toContain("--file <path|->");
  });
});
