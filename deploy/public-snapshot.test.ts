/**
 * Fails when the working tree holds something the next public snapshot would
 * refuse: a name deploy/public-snapshot.sh denies, in a file or a file name, or
 * a reference to a path the snapshot leaves out.
 *
 * The rules live only in that script, and this runs its `--check` mode, so a
 * pull request meets the same check as a release. Fix a failure by using a
 * neutral name in the example or test (alice, bob, example.com); the script's
 * output names each file and line.
 *
 * This file is left out of the snapshot with the script it runs, which is why
 * it is here and not in tests/.
 */

import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const script = fileURLToPath(new URL("public-snapshot.sh", import.meta.url));

it("has nothing in the working tree that a public snapshot would refuse", () => {
  const run = spawnSync("bash", [script, "--check"], { encoding: "utf8" });
  expect(run.error).toBeUndefined();
  // The message is the script's own report: each file and line, then what to do.
  expect(run.status, `\n${run.stderr}`).toBe(0);
  // About six seconds with the grep of macOS, under one with GNU grep.
}, 60_000);
