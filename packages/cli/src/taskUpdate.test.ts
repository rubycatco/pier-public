import { describe, expect, it } from "vitest";

import { UsageError, type Client } from "./api.ts";
import { TASK_HELP, taskCommand } from "./task.ts";

const fail = (): never => {
  throw new Error("sent a request");
};

/** `pier task update` with these options, on a client that refuses every request: what is refused here sends nothing. */
async function update(...options: string[]): Promise<number> {
  const client: Client = { get: fail, put: fail, post: fail, delete: fail, upload: fail, download: fail, patch: fail };
  return taskCommand({ client, env: {}, show: () => undefined }, ["update", "T-9", ...options]);
}

describe("a Task made to wait with pier task update (T-1602)", () => {
  it("is refused, naming pier task block, with the options it no longer has", async () => {
    for (const [options, named] of [
      [["--status", "waiting", "--waiting-on", "approval", "--note", "Merge?"], "--waiting-on"],
      [["--note=Merge?"], "--note"],
      [["--waiting-for", "@ada"], "--waiting-for"],
    ] as const) {
      await expect(update(...options)).rejects.toThrow(UsageError);
      await expect(update(...options)).rejects.toThrow(`pier task update has no ${named}. To wait for someone, ask with pier task block`);
    }
  });

  it("is refused with --status waiting alone", async () => {
    await expect(update("--status", "waiting")).rejects.toThrow("ask with pier task block");
  });

  it("takes those words as the value of another option", async () => {
    await expect(update("--title=--note")).rejects.toThrow("sent a request");
  });

  it("is not offered by the help", () => {
    expect(TASK_HELP).not.toMatch(/--waiting-on </);
    expect(TASK_HELP).not.toContain("--waiting-for");
  });
});
