import { randomUUID } from "node:crypto";

import { expect, it } from "vitest";

import { createEarlierSwitches } from "./earlierSwitches.ts";

it("drops the usage of Codex once for each switch to another account that an earlier server had asked for (T-2284, T-2390)", () => {
  const dropped: string[] = [];
  const answered = createEarlierSwitches(async (runnerId, runtime) => void dropped.push(`${runnerId}/${runtime}`));
  const says = (runtime: string, outcome: string, request_id: string = randomUUID()) => answered("ada-mac", { type: "runtime:account_result", request_id, runtime, outcome });
  for (const outcome of ["same", "failed", "listed", "lapsed"]) says("codex", outcome);
  // Nor of a runtime whose limit resets Pier does not spend.
  for (const runtime of ["claude", "grok", "another"]) says(runtime, "switched");
  expect(dropped).toEqual([]);

  const id = randomUUID();
  says("codex", "switched", id);
  // The daemon says it once more after a reconnection.
  says("codex", "switched", id);
  expect(dropped).toEqual(["ada-mac/codex"]);
  says("codex", "unknown");
  expect(dropped).toEqual(["ada-mac/codex", "ada-mac/codex"]);
});
