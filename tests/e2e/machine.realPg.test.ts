/**
 * A computer's memory and disk on Manage → Computers: read by the real daemon on this machine, sent to the server,
 * and still shown, with when, once the computer is offline and the server has restarted.
 */

import { afterEach, expect, it } from "vitest";

import type { RunnersResponse } from "../../packages/shared/src/protocol/index.ts";
import { eventually, startStack, type Stack } from "./stack.ts";

let stack: Stack;
afterEach(async () => {
  await stack.close();
});

const runnersSeen = async (): Promise<RunnersResponse["runners"]> => {
  const response = await fetch(`${stack.server.url}/api/runners`, { headers: { authorization: `Bearer ${stack.workspace.owner.token}` } });
  expect(response.status).toBe(200);
  return ((await response.json()) as RunnersResponse).runners;
};

it("keeps a computer's last memory and disk through its going offline and a server restart", async () => {
  stack = await startStack({ agent: () => undefined });
  const reported = await eventually(async () => {
    const [runner] = await runnersSeen();
    return runner?.online === true && runner.machine.memory !== null && runner.machine.disk !== null ? runner.machine : undefined;
  }, "the daemon to report its machine");
  expect(reported.memory!.available).toBeLessThanOrEqual(reported.memory!.total);
  expect(reported.disk!.used + reported.disk!.free).toBeLessThanOrEqual(reported.disk!.total);

  await stack.daemon.close();
  await stack.restartServer(async () => {});
  // The first request may go out on a keep-alive connection to the server that stopped.
  const [after] = await eventually(() => runnersSeen().catch(() => undefined), "the restarted server to answer");
  expect(after?.online).toBe(false);
  expect(after?.machine).toEqual(reported);
});
