import { spawn } from "node:child_process";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

const cli = fileURLToPath(new URL("./pier.ts", import.meta.url));

interface Finished {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** What the server is asked to send, held until the test answers it. */
interface Asked {
  readonly content: string;
  readonly sent: () => void;
  readonly heldBack: () => void;
}

const answer = (response: ServerResponse, status: number, body: unknown): void => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

describe("the draft of a message pier send was held back with", () => {
  let directory: string;
  let env: NodeJS.ProcessEnv;
  let close: () => Promise<void>;
  let arrived: Asked[];
  let waiting: ((asked: Asked) => void)[];

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "pier-draft-"));
    await writeFile(join(directory, "authorization"), "Authorization: Bearer t\n");
    arrived = [];
    waiting = [];
    const server = createServer((request, response) => {
      let text = "";
      request.on("data", (chunk: Buffer) => (text += chunk.toString("utf8")));
      request.on("end", () => {
        const asked: Asked = {
          content: (JSON.parse(text) as { content: string }).content,
          sent: () => answer(response, 201, { message: { conv_seq: 7 } }),
          heldBack: () => answer(response, 409, { error: { code: "UNSEEN_MESSAGES", message: "There is more to read." }, unseen: [], unseen_truncated: false }),
        };
        const next = waiting.shift();
        if (next === undefined) arrived.push(asked);
        else next(asked);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    close = () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    env = {
      PATH: process.env.PATH,
      PIER_PROXY_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      PIER_STATE_DIR: directory,
    };
  });
  afterEach(async () => {
    await close();
    await chmod(join(directory, "draft.json"), 0o600).catch(() => undefined);
    await chmod(directory, 0o700);
    await rm(directory, { recursive: true, force: true });
  });

  /** Runs `pier send`, as a process of its own. */
  const send = (...args: string[]): Promise<Finished> =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [cli, "send", ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  const nextAsked = (): Promise<Asked> => {
    const first = arrived.shift();
    return first === undefined ? new Promise((resolve) => waiting.push(resolve)) : Promise.resolve(first);
  };
  const drafts = async (): Promise<Record<string, { content: string }>> =>
    JSON.parse(await readFile(join(directory, "draft.json"), "utf8")) as Record<string, { content: string }>;
  const holdBack = async (target: string, content: string): Promise<void> => {
    const held = send(target, content);
    (await nextAsked()).heldBack();
    expect((await held).code).toBe(3);
  };

  it("stays when another message to the same conversation, sent before it was kept, turns out to have arrived", async () => {
    const first = send("#general", "first");
    const asked = await nextAsked();
    await holdBack("#general", "second");
    asked.sent();
    expect(await first).toMatchObject({ code: 0, stdout: "Sent to #general as message 7.\n", stderr: "" });
    expect(await drafts()).toMatchObject({ "#general": { content: "second" } });
  });

  it("stays when a newer one took the place of the one being sent", async () => {
    await holdBack("#general", "first");
    const first = send("#general", "--send-draft");
    const asked = await nextAsked();
    await holdBack("#general", "second");
    asked.sent();
    expect((await first).code).toBe(0);
    expect(await drafts()).toMatchObject({ "#general": { content: "second" } });
  });

  it("goes once it is sent, or another message is sent in its place, and others stay", async () => {
    await holdBack("#dev", "elsewhere");
    for (const args of [["--send-draft"], ["written anew"]]) {
      await holdBack("#general", "kept");
      const sending = send("#general", ...args);
      (await nextAsked()).sent();
      expect((await sending).code).toBe(0);
      expect(Object.keys(await drafts())).toEqual(["#dev"]);
    }
    expect((await readdir(directory)).toSorted()).toEqual(["authorization", "draft.json"]);
  });

  it("is said to be left behind after the receipt, when the message was sent but it cannot be removed", async () => {
    await holdBack("#general", "first");
    await chmod(join(directory, "draft.json"), 0o400);
    await chmod(directory, 0o500);
    const sending = send("#general", "--send-draft");
    (await nextAsked()).sent();
    const { code, stdout, stderr } = await sending;
    expect(stdout).toBe("Sent to #general as message 7.\n");
    expect(stderr).toMatch(/^pier: The message was sent, but its draft could not be removed \(EACCES.*\)\. Do not send it again/);
    expect(stderr).toContain("pier send '#general' --discard-draft");
    expect(code).toBe(0);
  });
});
