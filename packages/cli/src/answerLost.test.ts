import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterEach, describe, expect, it } from "vitest";

import { lostAnswerNote, whereToLook } from "./answerLost.ts";
import { answerLost, ApiError, connect } from "./api.ts";

describe("where to look when a command's answer was lost", () => {
  it("names the list or the thing that shows whether it was done", () => {
    expect(whereToLook("wake", ["--in", "10m", "look at the build"])).toBe("pier wake list");
    expect(whereToLook("wake", ["cancel", "640"])).toBe("pier wake list");
    expect(whereToLook("exec", ["grok-4.7", "Is the reconnect right?"])).toBe("pier runs");
    expect(whereToLook("exec", [])).toBeUndefined();
    expect(whereToLook("doc", ["create", "A review", "--home", "#dev"])).toBe("pier doc list");
    expect(whereToLook("doc", ["edit", "D-71", "--old", "a", "--new", "b"])).toBe("pier doc show D-71");
    expect(whereToLook("doc", ["comment", "D-71", "looks right"])).toBe("pier doc comments D-71");
    expect(whereToLook("doc", ["archive", "D-71"])).toBe("pier doc show D-71");
    expect(whereToLook("task", ["create", "Fix it", "--depends-on", "T-10"])).toBe("pier task list");
    expect(whereToLook("task", ["block", "T-496", "--reason", "May I? See T-12:3"])).toBe("pier task show T-496");
    expect(whereToLook("agents", ["set", "@keel", "--model", "m", "--task", "T-346"])).toBe("pier task show T-346");
    expect(whereToLook("runners", ["pause", "mini", "--task=T-346"])).toBe("pier task show T-346");
    expect(whereToLook("bg", ["web", "--", "pnpm", "dev"])).toBe("pier bg list");
  });

  it("quotes a conversation to read, so that a shell does not take # for a comment", () => {
    expect(whereToLook("send", ["#general:12", "on it"])).toBe("pier read '#general:12'");
    expect(whereToLook("send", ["general", "hi"])).toBe("pier read '#general'");
    expect(whereToLook("send", ["--force", "T-42", "done"])).toBe("pier read 'T-42'");
  });

  it("says nothing more for a command that changes nothing, a POST that only reads included", () => {
    for (const [command, args] of [
      ["read", ["#general"]],
      ["inbox", []],
      ["wake", ["list"]],
      ["task", ["show", "T-4"]],
      ["task", ["list", "--mine"]],
      ["doc", ["show", "D-2"]],
      ["bg", ["list"]],
      ["debug", ["report", "--about", "T-4"]],
      ["runners", ["--usage"]],
      ["runs", ["logs", "x"]],
      ["guide", ["#dev"]],
    ] as const) {
      expect(whereToLook(command, args), `${command} ${args.join(" ")}`).toBeUndefined();
      expect(lostAnswerNote(command, args)).toBeUndefined();
    }
  });

  it("asks to look before trying again, in general terms where there is no one place", () => {
    expect(lostAnswerNote("wake", ["--in", "5m", "x"])).toBe(
      "Whether it was done is not known: the request may have reached Pier before its answer was lost. Look before you try again: pier wake list",
    );
    expect(lostAnswerNote("attach", ["T-4", "report.json"])).toBe(
      "Whether it was done is not known: the request may have reached Pier before its answer was lost. Look at what it changes before you try again.",
    );
  });
});

/** What the request failed with. */
const failure = async (attempt: Promise<unknown>): Promise<unknown> => attempt.then(() => expect.unreachable("it was answered"), (error: unknown) => error);

describe("which failed requests lost their answer", () => {
  let close: (() => Promise<void>) | undefined;
  let port = 0;
  afterEach(async () => {
    await close?.();
    close = undefined;
  });

  /** A server that answers each request with `handle`, and the client for it. */
  async function serving(handle: (request: IncomingMessage, response: ServerResponse) => void): Promise<ReturnType<typeof connect>> {
    const server = createServer(handle);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    close = () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      });
    ({ port } = server.address() as AddressInfo);
    return connect({ PIER_URL: `http://127.0.0.1:${port}`, PIER_TOKEN: "t" });
  }

  it("a write whose connection broke after it was sent, read or not", async () => {
    const client = await serving((request) => {
      request.resume();
      request.on("end", () => request.socket.destroy());
    });
    const error = await failure(client.post("/api/wakes", { in_seconds: 60, reason: "x" }));
    expect(String(error)).toContain("Cannot reach Pier at");
    expect(answerLost(error)).toBe(true);
    // A read changes nothing, whatever became of it.
    expect(answerLost(await failure(client.get("/api/wakes")))).toBe(false);
  });

  it("a write whose answer broke off half way", async () => {
    const client = await serving((_request, response) => {
      response.writeHead(201, { "content-type": "application/json", "content-length": "100" });
      response.write('{"wake":');
      setTimeout(() => response.socket?.destroy(), 20);
    });
    const error = await failure(client.post("/api/wakes", {}));
    expect(String(error)).toContain("answered 201, and the answer broke off");
    expect(answerLost(error)).toBe(true);
  });

  it("a write the daemon's proxy could not take to the server, or a gateway gave up on", async () => {
    let status = 502;
    let body = JSON.stringify({ error: { code: "SERVER_UNREACHABLE", message: "The Pier server at https://x cannot be reached." } });
    const client = await serving((_request, response) => {
      response.writeHead(status, { "content-type": "application/json" });
      response.end(body);
    });
    const unreachable = await failure(client.post("/api/docs", {}));
    expect(unreachable).toBeInstanceOf(ApiError);
    expect((unreachable as ApiError).code).toBe("SERVER_UNREACHABLE");
    expect(answerLost(unreachable)).toBe(true);

    body = "<html>502 Bad Gateway</html>";
    expect(answerLost(await failure(client.post("/api/docs", {})))).toBe(true);
    status = 504;
    expect(answerLost(await failure(client.patch("/api/tasks/T-4", {})))).toBe(true);
  });

  it("not a refusal with Pier's reason, nor a request that never left", async () => {
    const client = await serving((_request, response) => {
      response.writeHead(409, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "TASK_CONFLICT", message: "T-4 is done." } }));
    });
    const refused = await failure(client.patch("/api/tasks/T-4", {}));
    expect((refused as ApiError).code).toBe("TASK_CONFLICT");
    expect(answerLost(refused)).toBe(false);

    await close?.();
    close = undefined;
    // Nothing listens there now: connecting is refused, so nothing was sent.
    const nobody = connect({ PIER_URL: `http://127.0.0.1:${port}`, PIER_TOKEN: "t" });
    expect(answerLost(await failure(nobody.post("/api/wakes", {})))).toBe(false);
  });
});
