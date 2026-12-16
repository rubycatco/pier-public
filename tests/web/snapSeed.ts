// The example workspace the screenshot script (snap.ts) shows: a little of everything the page draws, under fixed,
// readable names. It goes through the HTTP API wherever one exists, so a change to the API breaks it in
// webSnap.test.ts rather than silently.

import * as schema from "../../packages/server/src/db/schema.ts";
import { createActor, sayPrResult, sayTaskEvent, setTaskMergedPrs, startRun } from "../../packages/server/src/db/testing.ts";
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
  readonly tasks: {
    readonly todo: string;
    readonly inProgress: string;
    readonly answer: string;
    readonly approval: string;
    readonly done: string;
    /** Waits for the owner to answer several questions at once (T-473). */
    readonly questions: string;
    /** Several questions the owner answered (T-473). */
    readonly answeredQuestions: string;
    /**
     * A plan made from a direct message, two Tasks made in its workroom, one that needs one of them first, and a
     * follow-up whose brief names one: the Links view's chain (T-591).
     */
    readonly plan: string;
    /** An agent asks another to review a plan and gets a long answer after a note, then the owner approves the merge (T-677). */
    readonly handoff: string;
    /** A pull request's checks and Codex reviews through three pushes, folded by the page (T-706). */
    readonly watched: string;
  };
  readonly doc: string;
  /** The phone app's route Doc: the plan's chain and its follow-up are labelled `outcome=<it>` (T-593). */
  readonly route: string;
  /** A Doc whose `pier-view` block shows the open Tasks by Home (T-705); the next Doc shows those waiting, in a list. */
  readonly views: string;
}

interface Posted {
  readonly message: { readonly conv_seq: number; readonly conversation_id: string };
}

const minutes = (n: number) => n * 60_000;
/** One pull request merged into the example repository. */
const merged = (number: number, commit: string) => [{ repo: "rubycatco/pier", number, url: `https://github.com/rubycatco/pier/pull/${number}`, merge_commit: commit }];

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
  // Several questions at once (T-473): one card waiting, one answered.
  const cardQuestions = [
    { text: "Merge PR #312 now?", options: [{ text: "Merge now" }, { text: "After I add screenshots", detail: "About 20 minutes more" }] },
    { text: "Which docs should change with it?", multi: true, options: [{ text: "pier manual" }, { text: "D-2" }, { text: "README" }] },
    { text: "Deploy to prod after merging?", options: [{ text: "Deploy now", detail: "v50 deploys right after the merge" }, { text: "Not yet: hold it for the next release with the other web fixes" }] },
  ];
  const askCard = async (ref: string) => {
    await api("PATCH", `/api/tasks/${ref}`, { status: "in_progress" }, keel.token);
    return (
      await api<{ task: { waiting_event_id: string } }>(
        "PATCH",
        `/api/tasks/${ref}`,
        {
          status: "waiting",
          waiting_on: "answer",
          waiting_for: owner.handle,
          waiting_note: "Three questions before I merge PR #312: tap your answers.",
          waiting_questions: cardQuestions,
        },
        keel.token,
      )
    ).task.waiting_event_id;
  };
  const answeredQuestions = await task("Ship question cards", keel.handle);
  await api("POST", `/api/tasks/${answeredQuestions}/answer`, {
    answer: [
      '1. Merge PR #312 now? → "Merge now"',
      '2. Which docs should change with it? → "pier manual", "D-2"; other: "the API doc"',
      '3. Deploy to prod after merging? → "Not yet: hold it for the next release with the other web fixes"',
    ].join("\n"),
    waiting_event_id: await askCard(answeredQuestions),
  });
  const questions = await task("Ask several questions in one card", keel.handle);
  await askCard(questions);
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
  // Two more Docs that open with a status line (T-557), the list's second line; the runbook above has none.
  await api("POST", "/api/docs", {
    title: "Which runner to put on the cloud machine",
    home: channel,
    content: "# Which runner to put on the cloud machine\n\n> Status: decided / Conclusion: the same runner package as the mini, upgraded with each deploy / Next: open the Task for the first install.\n\n## Options\n\nThree were weighed.\n",
  });
  await api(
    "POST",
    "/api/docs",
    {
      title: "Doc 列表显示开头那行",
      content: "# Doc 列表显示开头那行\n\n> **状态**：已定（ada 在 T-4:3 选了这一条）/ 结论：列表在标题下显示每份 Doc 开头那行，没写的不显示 / 下一步：keel 实现，marlow 评审，合并后看一周再说要不要搜这一行\n\n## 为什么\n\n找结论要一篇篇点开。\n",
    },
    keel.token,
  );

  // A chain for the Links view (T-591): a plan from a direct message, the work made in its workroom, a follow-up by name.
  const asked = (await post(`@${keel.handle}`, "How should we build the phone app? Balance the work against how it feels.")).message.conv_seq;
  const fromDm = async (title: string, assignee: string, from: { target: string; seq: number }, body: Record<string, unknown> = {}) =>
    (await api<{ task: { ref: string } }>("POST", "/api/tasks", { title, home: channel, assignee, from_message: from, ...body })).task.ref;
  const plan = await fromDm("Choose how to build the phone app", keel.handle, { target: `@${keel.handle}`, seq: asked });
  await api("PATCH", `/api/tasks/${plan}`, { status: "in_progress" }, keel.token);
  const split = (await post(plan, "Two pieces of work follow from the route ada chose.", keel.token)).message.conv_seq;
  const reminders = await fromDm("Remind before the sign-in ends", keel.handle, { target: plan, seq: split });
  const push = await fromDm("Send pushes for mentions and direct messages", keel.handle, { target: plan, seq: split });
  const header = (await api<{ task: { ref: string } }>("POST", "/api/tasks", { title: "Polish the phone header after the reminders", home: channel, assignee: secondAgent.handle, depends_on: [reminders] })).task.ref;
  // How they worked on it (T-591): the reminders handed on, the push asked about twice and reviewed twice.
  await api("PATCH", `/api/tasks/${reminders}`, { assignee: secondAgent.handle });
  await api("PATCH", `/api/tasks/${push}`, { status: "in_progress" }, keel.token);
  await api("PATCH", `/api/tasks/${push}`, { status: "waiting", waiting_on: "answer", waiting_for: secondAgent.handle, waiting_note: "Group the pushes?" }, keel.token);
  await api("PATCH", `/api/tasks/${push}`, { waiting_for: workspace.owner.handle }, keel.token);
  await api("GET", `/api/conversations/${encodeURIComponent(push)}/messages?limit=50`);
  await api("POST", `/api/tasks/${push}/answer`, { answer: "One push per conversation." });
  for (const [head, status] of [["5d1c0a2", "completed"], ["43e870c", "completed"]] as const) {
    await sayPrResult(database.db, Number(push.slice(2)), "rubycatco/pier#364", `review:code:${head.padEnd(40, "0")}:${status}`, head.padEnd(40, "0"), `sees Codex's code review of rubycatco/pier#364 at ${head}: it found nothing.`);
  }
  await api("PATCH", `/api/tasks/${push}`, { status: "waiting", waiting_on: "approval", waiting_note: "Merge it?" }, keel.token);
  await api("POST", `/api/tasks/${push}/approve`, {});
  await api("PATCH", `/api/tasks/${push}`, { status: "done", result: "Mentions and direct messages now reach the phone." }, keel.token);
  const followUp = await task("Activity: leave closed Tasks out of Waiting on you", keel.handle, `After ${push} went live, Activity lists mentions in closed Tasks.`);
  await api("PATCH", `/api/tasks/${followUp}`, { status: "in_progress" }, keel.token);
  await api("PATCH", `/api/tasks/${followUp}`, { status: "done", result: "Closed Tasks no longer wait on anyone." }, keel.token);
  await api("PATCH", `/api/tasks/${plan}`, { status: "done", result: `Route chosen: fix the web app. The work is in ${reminders} and ${push}; the comparison is in ${doc}.` }, keel.token);
  await setTaskMergedPrs(database.db, Number(push.slice(2)), merged(364, "43e870c".padEnd(40, "0")));
  await setTaskMergedPrs(database.db, Number(followUp.slice(2)), merged(369, "b3a161b".padEnd(40, "0")));
  // The route's Doc, and the Tasks labelled as its work (T-593), the follow-up included though it was made elsewhere.
  const route = (
    await api<{ doc: { ref: string } }>("POST", "/api/docs", {
      title: "How to build the phone app",
      home: channel,
      folder: "pier/design",
      content: `# How to build the phone app\n\n> Status: ada chose A (${plan}) / Goal: pushes never fail silently / Still to do: ada checks three things on her phone.\n\n## Routes\n\nA fixes the web app; B wraps it in a native shell.\n`,
    })
  ).doc.ref;
  for (const ref of [plan, reminders, push, header, followUp]) await api("PATCH", `/api/tasks/${ref}`, { labels: { outcome: route } });
  // Places that only name the route Doc (T-627): a channel message, the push's workroom, a Task's brief.
  await post(channel, `The route is written up in ${route}; ada still checks three things on her phone.`, keel.token);
  await post(push, `Grouping follows ${route}: one push per conversation.`, keel.token);
  await task("Write the store listing", secondAgent.handle, `The listing copy follows ${route}, route A.`);

  // A plan review between two agents, then the owner's approval (T-677): a long Markdown answer and its request.
  const handoff = await task("Draw who woke whom in the usage timeline", keel.handle);
  await api("PATCH", `/api/tasks/${handoff}`, { status: "in_progress" }, keel.token);
  const planSeq = (await post(handoff, "TL;DR: the usage API needs two read-only fields per Run to draw the chain; no table, no migration.", keel.token)).message.conv_seq;
  await api("PATCH", `/api/tasks/${handoff}`, {
    status: "waiting",
    waiting_on: "answer",
    waiting_for: secondAgent.handle,
    waiting_note: `Please review the plan in ${handoff}:${planSeq}: two read-only fields on each Run of the usage API (\`deliveries\`, \`turns_at\`) to draw who woke whom. Reply 'ok' if it holds; otherwise say what to cut.`,
  }, keel.token);
  const readHandoff = (token?: string) => api("GET", `/api/conversations/${encodeURIComponent(handoff)}/messages?limit=50`, undefined, token);
  // Something said between the ask and its answer (T-914): the answer is a line at its own time pointing back up.
  await post(handoff, "While marlow reads: the Run detail page stays as it is.", keel.token);
  await readHandoff(secondAgent.token);
  await api("POST", `/api/tasks/${handoff}/answer`, {
    answer: [
      "TL;DR: Agreed on read-only `deliveries`, `turns_at` and source times in `/usage`; start after the three changes below.",
      "",
      "The counts alone cannot rebuild the 34 deliveries in T-2. Keep one click to open the timeline and one more for a Run's detail, with no settings.",
      "",
      "1. Draw each arrow from the message on its author's lane, and drop the fallback that guesses the sender from a Run's lifetime.",
      "2. Connect the receiving end to the Run's delivery. To reach a turn, reuse `turnsGiven` from `wakeTraces.ts` and pair starts and ends by `turn_seq`.",
      "3. Keep `created_at` and `kind`, and reuse `MessageDto.wake_return` and `by_server` (see `messages/queries.ts`).",
      "",
      "Accept it with those examples and with missing records: a Run whose start expired still shows its later deliveries.",
    ].join("\n"),
  }, secondAgent.token);
  await post(handoff, "Changed the plan as marlow asked; the timeline is drawn from the author's lane.", keel.token);
  const merge = {
    status: "waiting",
    waiting_on: "approval",
    waiting_for: owner.handle,
    waiting_note: "May I merge PR #412 (the usage timeline)? Approve and I merge it; it has no migration.",
  };
  // The owner talks it over first (T-695): nothing is approved, and the agent asks again.
  const firstAsk = (await api("PATCH", `/api/tasks/${handoff}`, merge, keel.token)) as { task: { waiting_event_id: string } };
  await readHandoff();
  await api("POST", `/api/tasks/${handoff}/answer`, { answer: "Does the old list still work for Runs older than a week?", waiting_event_id: firstAsk.task.waiting_event_id });
  await post(handoff, "Yes: Runs without deliveries fall back to the old list. Asking again.", keel.token);
  await api("PATCH", `/api/tasks/${handoff}`, merge, keel.token);
  await readHandoff();
  await api("POST", `/api/tasks/${handoff}/approve`, { note: "Yes, and **keep the old list** one more week in `Summary`." });

  // Another project's Tasks, and a Doc that shows every project's open Tasks side by side (T-705).
  await api("POST", "/api/channels", { name: "design", private: false, members: [] });
  for (const title of ["Pick the icon set for Today", "Sketch the empty Board"]) {
    await api("POST", "/api/tasks", { title, home: "#design", assignee: secondAgent.handle, labels: { phase: "b" } });
  }
  const views = (
    await api<{ doc: { ref: string } }>("POST", "/api/docs", {
      title: "Work by project",
      content: [
        "# Work by project",
        "",
        "```pier-view\nfilter: status=open\ngroup: home\nsort: waiting-age\nshow: assignee, pr, label:phase\n```",
        "",
      ].join("\n"),
    })
  ).doc.ref;
  await api("POST", "/api/docs", {
    title: "Waiting the longest",
    content: "# Waiting the longest\n\n```pier-view\nfilter: status=waiting\ngroup: assignee\nsort: waiting-age\nlayout: list\n```\n",
  });

  // A pull request watched through three pushes (T-706), in the words Pier server used before then: its events fold
  // into rows that say where it stands, around a wake set and come back between them.
  const watched = await task("Rework the sidebar around channels", keel.handle, "Channels first; direct messages move down.");
  await api("PATCH", `/api/tasks/${watched}`, { status: "in_progress" }, keel.token);
  const number = Number(watched.slice(2));
  const said = (key: string, head: string, content: string) => sayPrResult(database.db, number, "rubycatco/pier#425", key, head.padEnd(40, "0"), content);
  const pr = "rubycatco/pier#425";
  await said("watching", "5d7c009", `watches ${pr} (https://github.com/${pr.replace("#", "/pull/")}) for ${watched}: when its checks finish, Codex reviews it, or it is merged or closed, it is said here and whoever has the Task is woken. No pier wake is needed for these.`);
  const reviewed = async (head: string) => {
    await said(`review:code:${head}`, head, `sees Codex's code review of ${pr} at ${head}: it found nothing.`);
    await said(`review:security:${head}`, head, `sees Codex's security review of ${pr} at ${head}: it is done.`);
  };
  const NOT_LISTED = "Checks not created by then are not counted: before merging, make sure the required ones are among them.";
  await reviewed("5d7c009");
  for (const head of ["5d7c009", "56c9944", "2a719a0"]) await said(`checks:${head}:fail`, head, `sees the checks on ${pr} fail at ${head}: check (failure).`);
  await sayTaskEvent(database.db, number, "will come back here at 2026-12-14 12:55 UTC, in 30 min (wake 757): rebase on main, push, and let CI rerun");
  await sayTaskEvent(database.db, number, "is back, as it said at 2026-12-14 12:25 UTC (wake 757): rebase on main, push, and let CI rerun");
  await said("checks:269f8cc:pass", "269f8cc", `sees the checks on ${pr} pass at 269f8cc: all 4 checks GitHub listed at the time. ${NOT_LISTED}`);
  await reviewed("269f8cc");
  await reviewed("28beb42");
  await said("checks:28beb42:pass", "28beb42", `sees the checks on ${pr} pass at 28beb42: all 4 checks GitHub listed at the time. ${NOT_LISTED}`);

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

  return { channel, threadSeq, secondAgent: secondAgent.handle, tasks: { todo, inProgress, answer, approval, done, questions, answeredQuestions, plan, handoff, watched }, doc, route, views };
}
