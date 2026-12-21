/**
 * A channel's guide, from an owner's `pier guide` to what the agent's runtime is given: the frame from the server,
 * the daemon's choice for the session, and the input, with nothing faked but the model.
 */

import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { follow } from "../../packages/server/src/conversations/readState.ts";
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

/** How many unread messages `pier inbox` lists for the Doc. */
const listed = (inbox: string | undefined, ref: string) => new RegExp(`^${ref} +(\\d+) unread`, "m").exec(inbox ?? "")?.[1];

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

  it("is no longer unread for its versions once shown, while comments and talk on it are (T-1259)", async () => {
    const inputs: string[] = [];
    const inboxes: string[] = [];
    stack = await startStack({
      agent: async (agent) => {
        inputs.push(agent.turn.input);
        const shows = /show-whole (D-\d+)/.exec(agent.turn.input)?.[1];
        // All that is unread: the Docs owe the agent nothing, so its own inbox leaves them out (T-1262).
        if (shows !== undefined) inboxes.push((await agent.pier("inbox", "--all")).stdout);
        if (shows !== undefined) expect((await agent.pier("doc", "show", shows)).code).toBe(0);
        if (/list-inbox/.test(agent.turn.input)) inboxes.push((await agent.pier("inbox", "--all")).stdout);
      },
    });
    const { channel, workspace } = stack;
    const file = join(await mkdtemp(join(tmpdir(), "pier-guide-")), "rules.md");
    const write = async (title: string) => {
      await writeFile(file, `# ${title}\n\nRule 1.\n`);
      const created = await stack.asOwner("doc", "create", title, "--home", channel, "--file", file);
      expect(created.code, created.stderr).toBe(0);
      const ref = /D-\d+/.exec(created.stdout)?.[0] ?? "";
      // As an agent that once edited or commented on it: it follows the Doc's conversation.
      const shown = JSON.parse((await stack.asOwner("--json", "doc", "show", ref, "--outline")).stdout) as { doc: { conversation_id: string } };
      await stack.database.db.transaction((tx) => follow(tx, [workspace.agentId], shown.doc.conversation_id));
      return ref;
    };
    const editTimes = async (ref: string, times: number) => {
      for (let rule = 1; rule <= times; rule += 1) {
        const edited = await stack.asOwner("doc", "edit", ref, `--old=Rule ${rule}.`, `--new=Rule ${rule + 1}.`);
        expect(edited.code, edited.stderr).toBe(0);
      }
    };
    const guide = await write("Rules");
    const other = await write("Notes");
    expect((await stack.asOwner("guide", channel, guide)).code).toBe(0);
    await editTimes(guide, 3);
    await editTimes(other, 2);

    // The first turn in the channel is shown the guide. Its versions are unread, but owe the agent nothing (T-1262).
    await stack.asOwner("send", channel, `@${workspace.agent.handle} first`);
    await untilGiven(inputs, 1);
    expect(inputs[0]).toContain(`<channel-guide channel="${channel}" doc="${guide}" version="4"`);
    expect(inputs[0]).not.toContain("Waiting on you elsewhere");

    // That turn ended well: none of the versions is unread now. A comment on the guide, and a word in its conversation, are.
    expect((await stack.asOwner("doc", "comment", guide, "Whole Doc: shorter, please.")).code).toBe(0);
    expect((await stack.asOwner("send", guide, "Rule 4 is new.")).code).toBe(0);
    await stack.asOwner("send", channel, `@${workspace.agent.handle} list-inbox`);
    await untilGiven(inputs, 2);
    expect(listed(inboxes[0], guide)).toBe("2");

    // `pier doc show` through the daemon's proxy: the whole Doc shown, its versions are no longer unread either.
    await stack.asOwner("send", channel, `@${workspace.agent.handle} show-whole ${other}, then list-inbox`);
    await untilGiven(inputs, 3);
    expect(listed(inboxes[1], other)).toBe("2");
    expect(listed(inboxes[2], other)).toBeUndefined();
    expect(listed(inboxes[2], guide)).toBe("2");
  }, 30_000);
});
