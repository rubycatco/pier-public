// The example workspace the screenshot script (snap.ts) shows: a little of everything the page draws, under fixed,
// readable names. It goes through the HTTP API wherever one exists, so a change to the API breaks it in
// webSnap.test.ts rather than silently.

import * as schema from "../../packages/server/src/db/schema.ts";
import { createActor, startRun } from "../../packages/server/src/db/testing.ts";
import { buildSolidPng } from "./png.ts";
import type { WebStack } from "./stack.ts";

/** The names `startWebStack` gives the seeded owner, agent and channel for the script. */
export const SNAP_NAMES = { owner: "ada", agent: "keel", channel: "general" } as const;

/** What the seed made, by the names a route can use. */
export interface SnapWorld {
  readonly channel: string;
  /** The message of `channel` that has a thread under it. */
  readonly threadSeq: number;
  readonly secondAgent: string;
  readonly tasks: { readonly todo: string; readonly inProgress: string; readonly answer: string; readonly approval: string; readonly done: string };
  readonly doc: string;
}

interface Posted {
  readonly message: { readonly conv_seq: number; readonly conversation_id: string };
}

const minutes = (n: number) => n * 60_000;

export async function seedSnapWorld(stack: WebStack): Promise<SnapWorld> {
  const { api, database, server, workspace } = stack;
  const owner = workspace.owner;
  const keel = workspace.agent;
  const channel = `#${workspace.channelName}`;
  const secondAgent = await database.db.transaction(async (tx) => {
    const actor = await createActor(tx, "agent", {
      handle: "marlow",
      displayName: "Marlow",
      defaultRunnerId: workspace.runnerId,
      runtime: "codex",
      model: "gpt-5.5-codex",
      description: "Reviews designs and checks the page on phones.",
    });
    await tx.insert(schema.conversationMembers).values({ conversationId: workspace.channelId, actorId: actor.id });
    return actor;
  });

  // Pier refuses a message from someone who has not seen the ones before it, so each sender reads first.
  const post = async (target: string, content: string, token = owner.token) => {
    const path = `/api/conversations/${encodeURIComponent(target)}/messages`;
    // A thread that has no replies yet has nothing to read (404); the send below says whether the target is real.
    await api("GET", `${path}?limit=50`, undefined, token).catch(() => undefined);
    return api<Posted>("POST", path, { content }, token);
  };

  await post(channel, `Morning! @${keel.handle} where does the deploy stand?`);
  await post(
    channel,
    [
      "The deploy of `4f2c9e1` is live on Fly since 08:12 UTC.",
      "",
      "- migrations: none",
      "- runner package: unchanged",
      "- web bundle: 412 KB → 405 KB",
      "",
      "I'll keep an eye on the error rate for the next hour.",
    ].join("\n"),
    keel.token,
  );
  const threadRoot = await post(
    channel,
    "顶栏在手机上留白有点多，输入框也被挤高了。谁能看一下？截图见下面。",
  );
  const threadSeq = threadRoot.message.conv_seq;
  const thread = `${channel}:${threadSeq}`;
  await post(thread, `I can take it. The header uses \`py-3\` on every width; phones need \`py-2\`.`, secondAgent.token);
  await post(thread, "好的，改完附一张手机截图。");
  // The thread's last reply, easy to spot in a picture of `#general:3`.
  await post(thread, `Fixed in T-2: the phone header is 24px shorter now. @${owner.handle} before/after shots are in the Task.`, secondAgent.token);

  const png = buildSolidPng(480, 180, [0x3b, 0x6e, 0xa8]);
  const attachQuery = new URLSearchParams({ to: channel, name: "header-before.png" });
  const attachResponse = await fetch(`${server.url}/api/attachments?${attachQuery.toString()}`, {
    method: "POST",
    headers: { authorization: `Bearer ${owner.token}`, "content-type": "image/png" },
    body: new Uint8Array(png),
  });
  if (!attachResponse.ok) throw new Error(`Attachment upload failed (${attachResponse.status}): ${await attachResponse.text()}`);
  const attached = (await attachResponse.json()) as { attachment: { markdown: string } };
  await post(channel, `Before the fix:\n\n${attached.attachment.markdown}`);

  await post(
    channel,
    [
      "Release checklist for today:",
      "",
      "| Step | Who | State |",
      "| --- | --- | --- |",
      "| Rebase on `main` | keel | done |",
      "| CI and Codex | keel | done |",
      "| Owner approves | ada | waiting |",
      "",
      "```ts",
      "export function shouldDeploy(ci: Check, codex: Review): boolean {",
      '  return ci.state === "success" && codex.findings.every((finding) => finding.answered);',
      "}",
      "```",
      "",
      "Long links wrap: https://github.com/rubycatco/pier/actions/runs/12345678901/job/98765432109",
    ].join("\n"),
    keel.token,
  );
  await post(channel, `@${secondAgent.handle} could you check the board on a phone after lunch?`);
  await post(channel, "Will do. 我会顺便看暗色模式。", secondAgent.token);

  await post(`@${keel.handle}`, "Can you summarise yesterday's Runs for me?");
  await post(`@${owner.handle}`, "Yesterday: 14 Runs, 2 failed on a rate limit, both retried and finished.", keel.token);

  const task = async (title: string, assignee: string, brief?: string) =>
    (
      await api<{ task: { ref: string } }>("POST", "/api/tasks", {
        title,
        home: channel,
        assignee,
        ...(brief === undefined ? {} : { brief }),
      })
    ).task.ref;
  const todo = await task("Add a dark-mode toggle to Manage", keel.handle, "Owners asked for a switch next to the theme.");
  const inProgress = await task("Tighten the phone header", secondAgent.handle, "The header wastes 24px on phones; see the thread.");
  await api("PATCH", `/api/tasks/${inProgress}`, { status: "in_progress" }, secondAgent.token);
  await post(inProgress, "Started. The header and the composer share the padding token; splitting them.", secondAgent.token);
  const answer = await task("Choose the default board grouping", keel.handle);
  await api("PATCH", `/api/tasks/${answer}`, { status: "in_progress" }, keel.token);
  await api(
    "PATCH",
    `/api/tasks/${answer}`,
    {
      status: "waiting",
      waiting_on: "answer",
      waiting_for: owner.handle,
      waiting_note: "Group the board by assignee or by status by default?",
      waiting_options: [{ text: "By status" }, { text: "By assignee" }],
    },
    keel.token,
  );
  const approval = await task("Deploy the runner package 0.1.4", keel.handle);
  await api("PATCH", `/api/tasks/${approval}`, { status: "in_progress" }, keel.token);
  await api(
    "PATCH",
    `/api/tasks/${approval}`,
    {
      status: "waiting",
      waiting_on: "approval",
      waiting_for: owner.handle,
      waiting_note: "May I publish runner 0.1.4 (PR #81)? Approve and I tag and publish it.",
    },
    keel.token,
  );
  const done = await task("Fix the double tick on read receipts", keel.handle);
  await api("PATCH", `/api/tasks/${done}`, { status: "in_progress" }, keel.token);
  await api("PATCH", `/api/tasks/${done}`, { status: "done", result: "Receipts show one tick until read; merged in PR #79." }, keel.token);

  const doc = (
    await api<{ doc: { ref: string } }>("POST", "/api/docs", {
      title: "Release runbook",
      home: channel,
      folder: "pier/release",
      content: [
        "# Release runbook",
        "",
        "How a change goes from a merged PR to the server and the runners.",
        "",
        "## Before the deploy",
        "",
        "1. CI is green on `main`.",
        "2. No migration is waiting for approval.",
        "3. 部署窗口内没有人在跑长任务。",
        "",
        "## The deploy",
        "",
        "Fly builds the image from `main` and rolls it out machine by machine.",
        "",
        "```sh",
        "fly deploy --strategy rolling",
        "```",
        "",
        "## After the deploy",
        "",
        "- Upgrade each runner with `pier daemon upgrade --from <sha>`.",
        "- Watch the error rate for an hour.",
      ].join("\n"),
    })
  ).doc.ref;
  await api("POST", `/api/docs/${doc}/comments`, { body: "Should step 3 name who decides the window?" }, keel.token);

  // Others have read the channel, so receipts show.
  for (const reader of [keel, secondAgent]) {
    await api("GET", `/api/conversations/${encodeURIComponent(channel)}/messages?limit=50`, undefined, reader.token);
  }

  await database.db.transaction(async (tx) => {
    await startRun(tx, workspace, {
      status: "running",
      runtime: "claude",
      model: "claude-opus-5-5",
      inputTokens: 182_000,
      cacheReadTokens: 150_000,
      outputTokens: 6_400,
      leaseExpiresAt: new Date(Date.now() + minutes(10)),
    });
    await startRun(tx, workspace, {
      agentId: secondAgent.id,
      status: "stopped",
      runtime: "codex",
      model: "gpt-5.5-codex",
      inputTokens: 64_000,
      outputTokens: 2_100,
      startedAt: new Date(Date.now() - minutes(42)),
      endedAt: new Date(Date.now() - minutes(30)),
    });
  });

  return { channel, threadSeq, secondAgent: secondAgent.handle, tasks: { todo, inProgress, answer, approval, done }, doc };
}
