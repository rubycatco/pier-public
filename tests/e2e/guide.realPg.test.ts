/**
 * A channel's guide, from an owner's `pier guide` to what the agent's runtime is given: the frame from the server,
 * the daemon's choice for the session, and the input, with nothing faked but the model.
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { runsOf } from "../../packages/server/src/db/testing.ts";
import { eventually, startStack, type Stack } from "./stack.ts";

let stack: Stack;
afterEach(async () => {
  await stack.close();
});

/** Waits until no Run is at work and the agent has been given `count` inputs. */
const untilGiven = (inputs: readonly string[], count: number) =>
  eventually(async () => {
    const atWork = (await runsOf(stack.database.db)).filter((run) => run.status === "starting" || run.status === "running");
    return inputs.length >= count && atWork.length === 0 ? true : undefined;
  }, `${count} inputs, and every Run at rest`);

describe("a channel's guide", () => {
  it("is shown to the agent's session there once, above what woke it, and later what changed in it", async () => {
    const inputs: string[] = [];
    stack = await startStack({ agent: (agent) => void inputs.push(agent.turn.input) });
    const { channel, workspace } = stack;
    const file = join(await mkdtemp(join(tmpdir(), "pier-guide-")), "rules.md");
    await writeFile(file, "# Rules\n\n- Open a PR when done.\n");

    const created = await stack.asOwner("doc", "create", "Rules", "--home", channel, "--file", file);
    expect(created.code, created.stderr).toBe(0);
    const doc = /D-\d+/.exec(created.stdout)?.[0] ?? "";
    const bound = await stack.asOwner("guide", channel, doc);
    expect(bound.code, bound.stderr).toBe(0);
    expect((await stack.asOwner("channels")).stdout).toContain(`guide ${doc}`);

    await stack.asOwner("send", channel, `@${workspace.agent.handle} first`);
    await untilGiven(inputs, 1);
    await stack.asOwner("send", channel, `@${workspace.agent.handle} second`);
    await untilGiven(inputs, 2);
    const edited = await stack.asOwner("doc", "edit", doc, "--old=- Open a PR when done.", "--new=- Open a PR when done.\n- Never merge.");
    expect(edited.code, edited.stderr).toBe(0);
    await stack.asOwner("send", channel, `@${workspace.agent.handle} third`);
    await untilGiven(inputs, 3);

    // Below what the session may be told of Pier's versions (this server names none) when that is known by then.
    expect(inputs[0]).toMatch(
      new RegExp(`^(?:<pier-version>\\nPier server version unknown · daemon and CLI test\\n</pier-version>\\n\\n)?<channel-guide channel="${channel}" doc="${doc}" version="1" bytes="\\d+" complete="true">\\n# Rules\\n\\n- Open a PR when done\\.\\n</channel-guide>\\n\\nWoken by: a mention\\.`),
    );
    expect(inputs[1]).toMatch(/^Woken by: a mention\./);
    expect(inputs[2]).toMatch(
      new RegExp(`^<channel-guide-update channel="${channel}" doc="${doc}" from_version="1" version="2" format="diff" [^>]*>\\n@@[^\\n]*\\n(?: [^\\n]*\\n)*\\+- Never merge\\.\\n</channel-guide-update>\\n\\nWoken by: a mention\\.`),
    );
    // One session all along: the guide was not shown again.
    expect(await runsOf(stack.database.db)).toHaveLength(1);
  }, 15_000);
});
