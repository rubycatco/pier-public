import { describe, expect, it } from "vitest";

import type { WakeResponse } from "@pier/shared/protocol";

import { UsageError, type Client } from "./api.ts";
import { HELP } from "./help.ts";
import { wakeCommand } from "./wake.ts";

const unused = (): never => {
  throw new Error("not used");
};

function wakeHarness() {
  const posted: { path: string; body: unknown }[] = [];
  const shown: string[] = [];
  const response: WakeResponse = {
    wake: {
      number: 7,
      agent_handle: "sam",
      conversation: { id: "c1", kind: "task", name: null, target: "T-1" },
      due_at: "2026-12-25T00:00:00.000Z",
      created_at: "2026-12-24T00:00:00.000Z",
      reason: "check tomorrow",
      every: null,
    },
  };
  const client: Client = {
    get: unused,
    post: async <T>(path: string, body: unknown): Promise<T> => {
      posted.push({ path, body });
      return response as T;
    },
    put: unused,
    delete: unused,
    upload: unused,
    download: unused,
    patch: unused,
  };
  const show = <T>(data: T, asText: (data: T) => string): void => {
    shown.push(asText(data));
  };
  return { posted, shown, context: { client, env: { PIER_PROXY_URL: "http://127.0.0.1:9999" }, show } };
}

describe("pier wake --in and help wording", () => {
  it("accepts 1d and names 1d in the usage error for an invalid duration", async () => {
    const { posted, context } = wakeHarness();
    await wakeCommand(context, ["--in", "1d", "check tomorrow"]);
    expect(posted).toEqual([{ path: "/api/wakes", body: { in_seconds: 86_400, reason: "check tomorrow" } }]);

    await expect(wakeCommand(context, ["--in", "tomorrow", "check"])).rejects.toThrow(
      new UsageError('Say how long from now as a length of time such as 90s, 10m, 2h, 1h30m or 1d, not "tomorrow".'),
    );
  });

  it("lists 1d for --in and states the wake delay limits as defaults overridable by PIER_WAKE_MAX_DELAY_HOURS", () => {
    expect(HELP).toContain("A time such as 90s, 10m, 2h or 1d.");
    expect(HELP).toContain("By default, --in and --at reach at most a day ahead (90 d in");
    expect(HELP).toContain("PIER_WAKE_MAX_DELAY_HOURS, that limit applies to both");
  });
});
