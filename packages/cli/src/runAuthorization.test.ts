import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { connect } from "./api.ts";
import { runToken } from "./runAuthorization.ts";

let directory: string;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "pier-run-key-"));
});
afterEach(() => rmSync(directory, { recursive: true, force: true }));
const inRun = (): NodeJS.ProcessEnv => ({ PIER_PROXY_URL: "http://127.0.0.1:9", PIER_STATE_DIR: directory, PIER_TOKEN: "a-person", PIER_RUN_TOKEN: "in-the-environment" });
const keep = (text: string): void => writeFileSync(join(directory, "authorization"), text);

describe("the key of a Run's commands", () => {
  it("is read from the Run's directory, not from the environment", () => {
    keep("Authorization: Bearer made-up\n");
    expect(runToken(inRun())).toBe("made-up");
    expect(() => connect(inRun())).not.toThrow();
  });

  it.each([
    ["is missing", undefined],
    ["is empty", ""],
    ["holds something else", "made-up\n"],
    ["holds more than the one line", "Authorization: Bearer made-up\nX-Other: 1\n"],
  ])("is not replaced by a person's, nor by one in the environment, when its file %s", (_what, text) => {
    if (text !== undefined) keep(text);
    expect(runToken(inRun())).toBeUndefined();
    expect(() => connect(inRun())).toThrow(`This Run's key cannot be read from ${join(directory, "authorization")}.`);
  });

  it("is asked for by the name of what is missing when the Run's directory is not known", () => {
    expect(() => connect({ ...inRun(), PIER_STATE_DIR: undefined })).toThrow("PIER_STATE_DIR is not set.");
  });
});
