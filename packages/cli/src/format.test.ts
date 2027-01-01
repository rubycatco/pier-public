import { describe, expect, it } from "vitest";

import {
  formatMinute,
  SOMEDAY,
  type CredentialLimitDto,
  type DocContentResponse,
  type DocDto,
  docStructure,
  type MessageDto,
  type QueuedWakeDto,
  type ReadMessagesResponse,
  type RefSourceDto,
  type RunDto,
  type TaskDto,
  type TaskWorkspaceResponse,
  type WakeDto,
} from "@pier/shared/protocol";

import { formatDocs, LISTED_STATUS_LINE_MAX } from "./docList.ts";
import { formatAllRefs, formatDoc, formatDocOutline, formatDocSection, formatRefsFooter, formatSectionNotFound } from "./format.ts";
import { audienceOf, formatActors, formatAudience, formatChannels, formatCreatedChannel, formatMembership, formatGuide, formatInbox, formatRenamed, formatMembers, formatMessages, formatRuns, formatSearch, formatTask, formatTaskWorkspace, formatWakeCanceled, formatWakeSet, formatWakes, formatWatch, table, withJoined, withNotWoken } from "./format.ts";

const answer = (changes: Partial<TaskWorkspaceResponse> = {}): TaskWorkspaceResponse => ({
  task_ref: "T-42",
  workspace: { repo_path: "/code/app", path: "/home/luo/.pier/worktrees/T-42/app", branch: "pier/T-42" },
  created: true,
  setup: null,
  ...changes,
});
const WHERE = "T-42 works in /home/luo/.pier/worktrees/T-42/app\n  branch      pier/T-42\n  repository  /code/app\n\n";
const FRESH =
  "It is a new checkout: it holds what git tracks and nothing else, so no installed dependencies and no untracked files such as .env.";

describe("what pier task workspace prints", () => {
  it("names the directory first, and says of a new worktree that nothing is installed in it", () => {
    expect(formatTaskWorkspace(answer())).toBe(WHERE + FRESH);
  });

  it("says of a worktree the Task had that it is as it was left, and nothing about setup", () => {
    expect(formatTaskWorkspace(answer({ created: false }))).toBe(`${WHERE}T-42 had this worktree already. It is as it was left.`);
  });

  it("says that the repository's setup ran, and shows what it printed only when it did not succeed", () => {
    expect(formatTaskWorkspace(answer({ setup: { exit_code: 0, output: "added 312 packages" } }))).toBe(
      `${WHERE}${FRESH}\nThe repository's .pier/worktree-setup ran in it and succeeded.`,
    );
    expect(formatTaskWorkspace(answer({ setup: { exit_code: 7, output: "starting\nno network" } }))).toBe(
      `${WHERE}${FRESH}\nThe repository's .pier/worktree-setup ran in it and failed with exit status 7. The worktree is there all the same.\nIts output ended with:\n  │ starting\n  │ no network`,
    );
    expect(formatTaskWorkspace(answer({ setup: { exit_code: null, output: "" } }))).toBe(
      `${WHERE}${FRESH}\nThe repository's .pier/worktree-setup ran in it and was stopped before it finished. The worktree is there all the same.`,
    );
  });
});

const message = (seq: number, changes: Partial<MessageDto> = {}): MessageDto => ({
  id: `00000000-0000-4000-8000-00000000000${seq}`,
  conversation_id: "11111111-1111-4111-8111-111111111111",
  conv_seq: seq,
  sender_id: "22222222-2222-4222-8222-222222222222",
  sender_handle: "luo",
  kind: "chat",
  content: `message ${seq}`,
  mentions: [],
  created_at: "2026-12-06T13:42:00.000Z",
  ...changes,
});
const page = (conversation: ReadMessagesResponse["conversation"], messages: MessageDto[]): ReadMessagesResponse => ({
  conversation,
  messages,
  last_seq: messages.length,
  last_read_seq: messages.length,
});
const DEV = { id: "11111111-1111-4111-8111-111111111111", kind: "channel", name: "dev", target: "#dev" } as const;

describe("threads in what pier prints", () => {
  it("says under a channel's message how many replies its thread has, and how to read them", () => {
    expect(formatMessages(page(DEV, [message(1, { thread_replies: 3 }), message(2, { thread_replies: 1 }), message(3)]))).toBe(
      [
        "#dev: messages 1 to 3 of 3",
        "",
        "[1] @luo  2026-12-06 13:42 UTC\n  │ message 1\n  └ 3 replies in thread: pier read '#dev:1'",
        "",
        "[2] @luo  2026-12-06 13:42 UTC\n  │ message 2\n  └ 1 reply in thread: pier read '#dev:2'",
        "",
        "[3] @luo  2026-12-06 13:42 UTC\n  │ message 3",
      ].join("\n"),
    );
  });

  it("says the same under a direct message, with the thread as the reader addresses it", () => {
    const direct = { id: "44444444-4444-4444-8444-444444444444", kind: "dm", name: null, target: "@pick" } as const;
    expect(formatMessages(page(direct, [message(1, { conv_seq: 60, thread_replies: 2 })])).split("\n").at(-1)).toBe(
      "  └ 2 replies in thread: pier read '@pick:60'",
    );
  });

  it("numbers a thread's replies with the message it hangs from, so none reads as a message of the conversation above (T-234)", () => {
    const thread = { id: "55555555-5555-4555-8555-555555555555", kind: "thread", name: null, target: "@alice:15" } as const;
    expect(formatMessages(page(thread, [message(13), message(14)]))).toBe(
      [
        "@alice:15: replies 13 to 14 of 2",
        "",
        "[15:13] @luo  2026-12-06 13:42 UTC\n  │ message 13",
        "",
        "[15:14] @luo  2026-12-06 13:42 UTC\n  │ message 14",
      ].join("\n"),
    );
    expect(formatMessages(page(thread, []))).toBe("@alice:15: nothing to show (0 replies, read up to 0).");
    // A thread known only by its id (under an archived channel): which message it hangs from is not shown, so `reply`.
    const archived = { ...thread, target: thread.id };
    expect(formatMessages(page(archived, [message(14)])).split("\n").slice(0, 3)).toEqual([
      `${thread.id}: reply 14 of 1`,
      "",
      "[reply 14] @luo  2026-12-06 13:42 UTC",
    ]);
    const found = formatSearch({ results: [{ conversation: thread, message: message(14) }], truncated: false, docs: [], docs_truncated: false });
    expect(found).toContain("@alice:15\n[15:14] @luo  ");
  });

  it("names a thread by its target, in a page of it and in the inbox", () => {
    const thread = { id: "33333333-3333-4333-8333-333333333333", kind: "thread", name: null, target: "#dev:1" } as const;
    expect(formatMessages(page(thread, [message(1)])).split("\n")[0]).toBe("#dev:1: reply 1 of 1");
    expect(formatInbox({ entries: [{ conversation: thread, unread: 2, unread_capped: false, mentioned: false, last_chat_at: "2026-12-06T13:42:00.000Z" }] })).toBe(
      "thread #dev:1  2 unread",
    );
  });
});

describe("what an agent's pier inbox says when nothing unread waits on it (T-1262)", () => {
  const asking = { ref: "T-9", title: "Pick a port", waiting_on: "answer", waiting_note: "Which port?" } as TaskDto;

  it("says nothing unread waits on it, not that nothing is new, and where the rest is", () => {
    const rest = "`pier inbox --all` lists every one with something new.";
    expect(formatInbox({ entries: [] }, { owed: true })).toBe(`No unread conversation waits on you. ${rest}`);
    expect(formatInbox({ entries: [], waiting_on_you: [asking] }, { owed: true }).split("\n\n")).toEqual([
      "Waiting on you:\n  T-9  an answer  Which port?",
      `No other unread conversation waits on you. ${rest}`,
    ]);
    // All of it, or a person's: as before.
    expect(formatInbox({ entries: [] })).toBe("Nothing new.");
    expect(formatInbox({ entries: [], waiting_on_you: [asking] }).endsWith("\n\nNothing else new.")).toBe(true);
  });
});

/** The last paragraph of a page of #dev: what it says about going on. */
const readOnAt = (messages: MessageDto[], lastSeq: number, lastReadSeq: number, wentOn = true): string =>
  formatMessages({ ...page(DEV, messages), last_seq: lastSeq, last_read_seq: lastReadSeq }, wentOn).split("\n\n").at(-1) ?? "";

describe("how pier read says to go on reading", () => {
  const at = readOnAt;

  it("goes on with --unread where the page moved the read position, or showed the newest messages", () => {
    expect(at([message(3)], 5, 3)).toBe("Read up to 3 of 5. `pier read '#dev' --unread` continues from there.");
    expect(at([message(8), message(9)], 9, 2, false)).toBe("Read up to 2 of 9. `pier read '#dev' --unread` continues from there.");
  });

  it("goes on after the page where the page went on from somewhere and moved nothing, since --unread would start before it again (T-572)", () => {
    expect(at([message(3)], 4, 2)).toBe(
      "Your read position stays at 2 of 4, before this page (`pier manual reading-and-sending`). `pier read '#dev' --after 3` continues after this page.",
    );
    // Paging on with --after, the read position further back still.
    expect(at([message(4)], 6, 0)).toContain("`pier read '#dev' --after 4` continues after this page.");
    // Moved only part of the way: a wake of the agent's own lies on the page.
    expect(at([message(3), message(4), message(5)], 6, 3)).toContain("`pier read '#dev' --after 5` continues after this page.");
    expect(at([message(3), message(4)], 4, 2)).toBe("Your read position stays at 2 of 4, before this page (`pier manual reading-and-sending`).");
  });
});

const NOW = new Date("2026-12-06T10:00:00.000Z");
const wake = (changes: Partial<WakeDto> = {}): WakeDto => ({
  number: 12,
  agent_handle: "keel",
  conversation: { id: "c0000000-0000-4000-8000-000000000001", kind: "task", name: null, target: "T-42" },
  due_at: "2026-12-06T10:10:00.000Z",
  reason: "look at the review",
  created_at: NOW.toISOString(),
  ...changes,
});
const DUE = formatMinute("2026-12-06T10:10:00.000Z");

describe("what pier wake prints", () => {
  it("says of a wake that was set where and when, that nothing is to be waited for, and how to call it off", () => {
    const receipt =
      `Set wake 12: you are woken in T-42 at ${DUE}, in 10 min, and given your reason back.\n` +
      "There is nothing to wait for: end your turn when you are done. pier wake cancel 12 calls it off.";
    expect(formatWakeSet({ wake: wake() })).toBe(receipt);
    expect(formatWakeSet({ wake: wake(), others: [] })).toBe(receipt);
  });

  it("lists after it the other wakes still to come in the same conversation, each with the command that calls it off", () => {
    const sooner = wake({ number: 9, due_at: "2026-12-06T10:05:00.000Z", reason: "is PR #3 green" });
    const later = wake({ number: 11, due_at: "2026-12-06T12:00:00.000Z", reason: "two\nlines" });
    const receipt = (others: WakeDto[]): string[] => formatWakeSet({ wake: wake(), others }).split("\n").slice(2);
    expect(receipt([sooner])).toEqual([
      "",
      "You also have this wake still to come in T-42. Call off any you no longer need:",
      `wake 9 at ${formatMinute(sooner.due_at)}, in 5 min: pier wake cancel 9 calls it off`,
      "  │ is PR #3 green",
    ]);
    expect(receipt([sooner, later])).toEqual([
      "",
      "You also have these wakes still to come in T-42. Call off any you no longer need:",
      `wake 9 at ${formatMinute(sooner.due_at)}, in 5 min: pier wake cancel 9 calls it off`,
      "  │ is PR #3 green",
      `wake 11 at ${formatMinute(later.due_at)}, in 2 h: pier wake cancel 11 calls it off`,
      "  │ two",
      "  │ lines",
    ]);
  });

  it("says of one that was called off whose it was", () => {
    expect(formatWakeCanceled(wake())).toBe(`Called off wake 12: @keel is not woken in T-42 at ${DUE}.`);
  });

  it("lists the wakes still to come with their reasons set off, and says so when there are none", () => {
    const late = wake({ number: 13, due_at: "2026-12-06T09:59:59.000Z", reason: "two\nlines" });
    expect(formatWakes({ wakes: [late, wake()] }, NOW)).toBe(
      `13  @keel in T-42 at ${formatMinute(late.due_at)}, due now\n  │ two\n  │ lines\n12  @keel in T-42 at ${DUE}, in 10 min\n  │ look at the review`,
    );
    expect(formatWakes({ wakes: [] }, NOW)).toBe("No wakes are set.");
  });

  it("says of one that comes back by a rule when it comes first, by which rule, and that it does until called off", () => {
    const daily = wake({ every: "day@10:10" });
    expect(formatWakeSet({ wake: daily }).split("\n")[0]).toBe(
      `Set wake 12: you are woken in T-42 every day at 10:10 UTC, first at ${DUE}, and given your reason back each time, until it is called off.`,
    );
    expect(formatWakeCanceled(daily)).toBe("Called off wake 12: @keel is no longer woken in T-42 every day at 10:10 UTC.");
    expect(formatWakes({ wakes: [daily] }, NOW)).toBe(`12  @keel in T-42 at ${DUE}, in 10 min, then every day at 10:10 UTC\n  │ look at the review`);
    expect(formatWakeSet({ wake: wake({ number: 13 }), others: [daily] }).split("\n")[4]).toBe(
      `wake 12 at ${DUE}, in 10 min, then every day at 10:10 UTC: pier wake cancel 12 calls it off`,
    );
  });
});

describe("a receipt for what woke nobody", () => {
  it("has a second line that says who was not woken and why, and none otherwise", () => {
    expect(withNotWoken("Sent as message 7 in #general.", {})).toBe("Sent as message 7 in #general.");
    expect(withNotWoken("Sent as reply 3 in #general:7.", { not_woken_followers: ["keel"] })).toBe(
      "Sent as reply 3 in #general:7.\n@keel follows this thread and is not woken by it: an agent's reply wakes only the agents it names. Name one to have it go on.",
    );
    expect(withNotWoken("Sent as reply 3 in #general:7.", { not_woken_followers: ["keel", "sam"] })).toContain(
      "@keel, @sam follow this thread and are not woken by it",
    );
    expect(withNotWoken("Sent as message 7 in #general.", { not_woken: { handles: ["keel"], hop: 4, limit: 4 } })).toBe(
      "Sent as message 7 in #general.\n@keel is not woken by it: this is hop 4 since a person's message, and from hop 4 on agents wake no agents. A person's message starts the count over.",
    );
  });

  it("says which limit held, once changes to Tasks have one of their own", () => {
    expect(withNotWoken("Sent as message 7 in T-3.", { not_woken: { handles: ["keel"], hop: 5, limit: 4, task_limit: 16 } })).toBe(
      "Sent as message 7 in T-3.\n@keel is not woken by it: this is hop 5 since a person's message, and from hop 4 on what agents say wakes no agents; " +
        "changes to Tasks (giving one, asking, answering, reopening) still do below hop 16. A person's message starts the count over.",
    );
    expect(withNotWoken("Answered T-3.", { not_woken: { handles: ["keel", "sam"], hop: 16, limit: 16, task_limit: 16 } })).toBe(
      "Answered T-3.\n@keel, @sam are not woken by it: this is hop 16 since a person's message, and from hop 16 on nothing agents do wakes an agent, " +
        "changes to Tasks included. A person's message starts the count over.",
    );
  });
});

describe("a receipt for a mention that put someone in the channel", () => {
  it("names those it put there, and says nothing otherwise", () => {
    expect(withJoined("Sent to #dev as message 7.", {})).toBe("Sent to #dev as message 7.");
    expect(withJoined("Sent to #dev:3 as message 2.", { joined: { channel: "dev", handles: ["keel", "v50"] } })).toBe(
      "Sent to #dev:3 as message 2.\nAdded @keel, @v50 to #dev: mentioned there, and not in it until now.",
    );
  });
});

describe("where pier task workspace points to the repository's guide", () => {
  const GUIDE = "Read /home/luo/.pier/worktrees/T-42/app/AGENTS.md before editing this worktree.";

  it("ends a new worktree's answer with the guide's path", () => {
    expect(formatTaskWorkspace(answer(), "/home/luo/.pier/worktrees/T-42/app/AGENTS.md")).toBe(`${WHERE}${FRESH}\n${GUIDE}`);
  });

  it("ends the answer for a worktree the Task had with it too, since a later session needs it as well", () => {
    expect(formatTaskWorkspace(answer({ created: false }), "/home/luo/.pier/worktrees/T-42/app/AGENTS.md")).toBe(
      `${WHERE}T-42 had this worktree already. It is as it was left.\n${GUIDE}`,
    );
  });

  it("prints as before when the repository has no guide", () => {
    expect(formatTaskWorkspace(answer({ created: false }))).toBe(`${WHERE}T-42 had this worktree already. It is as it was left.`);
    expect(formatTaskWorkspace(answer())).toBe(WHERE + FRESH);
  });
});

describe("where pier task workspace says a new branch starts", () => {
  const remote = { from: "remote", name: "origin/main", commit: "4f2a9c1e88b0d3", subject: "Merge pull request #29", remote_skipped: null, local_ahead: 0 } as const;

  it("names the commit, and that the remote was fetched just now", () => {
    expect(formatTaskWorkspace(answer({ started_from: remote }))).toBe(
      `${WHERE.replace("\n\n", "\n")}  starts at   origin/main, fetched just now: 4f2a9c1e88 Merge pull request #29\n\n${FRESH}`,
    );
  });

  it("says what the main checkout has that the branch lacks", () => {
    expect(formatTaskWorkspace(answer({ started_from: { ...remote, local_ahead: 2 } }))).toContain(
      "The main checkout has 2 commits that origin/main does not have. They are not in this branch.",
    );
  });

  it("says why it starts at the main checkout instead, so that whoever works there checks", () => {
    const local = { from: "local", name: "HEAD", commit: "e1a5b5f0a1", subject: "Older work", remote_skipped: "origin could not be fetched (no answer within 20 s)", local_ahead: 0 } as const;
    expect(formatTaskWorkspace(answer({ started_from: local }))).toBe(
      [
        "T-42 works in /home/luo/.pier/worktrees/T-42/app",
        "  branch      pier/T-42",
        "  repository  /code/app",
        "  starts at   the main checkout's HEAD: e1a5b5f0a1 Older work",
        "",
        "The branch does not start at the remote's default branch: origin could not be fetched (no answer within 20 s). The main checkout may be behind the remote: compare before you build on it.",
        FRESH,
      ].join("\n"),
    );
  });

  it("says of a branch that was there that the worktree continues on it", () => {
    const branch = { from: "branch", name: "pier/T-42", commit: "77aa00bb11cc", subject: "Fix the clock", remote_skipped: null, local_ahead: 0 } as const;
    expect(formatTaskWorkspace(answer({ started_from: branch }))).toContain("  continues   at 77aa00bb11 Fix the clock: the branch was there already, and is as it was left\n");
  });

  it("says when the repository's setup was not run, and why", () => {
    expect(formatTaskWorkspace(answer({ started_from: remote, setup_skipped: "its .pier/worktree-setup is not the one in the main checkout. Read it, then run it yourself if it is safe" }))).toMatch(
      /\nThe repository's setup was not run: its \.pier\/worktree-setup is not the one in the main checkout\. Read it, then run it yourself if it is safe\.$/,
    );
  });

  it("prints as before for a daemon that does not say", () => {
    expect(formatTaskWorkspace(answer({ started_from: undefined }))).toBe(WHERE + FRESH);
  });
});

describe("who is here, and who is in a channel", () => {
  it("lists people and agents in columns, with what runs an agent and what it is for set off below it", () => {
    expect(
      formatActors({
        actors: [
          { id: "1", handle: "marlow", kind: "human", display_name: "Ann Tam", description: null, runtime: null },
          { id: "2", handle: "scout", kind: "agent", display_name: "scout", description: "Works on Pier itself.\nAsk it about the daemon.", runtime: "claude" },
          { id: "3", handle: "tibo", kind: "agent", display_name: "tibo", description: "", runtime: "codex" },
        ],
      }),
    ).toBe(
      [
        "@marlow  person  Ann Tam",
        "@scout   agent   scout    claude",
        "  │ Works on Pier itself.",
        "  │ Ask it about the daemon.",
        "@tibo    agent   tibo     codex",
      ].join("\n"),
    );
  });

  it("marks owners and admin agents, who can help with channels, and says nothing of roles an older server does not send", () => {
    expect(
      formatActors({
        actors: [
          { id: "1", handle: "marlow", kind: "human", display_name: "Ann Tam", description: null, runtime: null, role: "owner" },
          { id: "2", handle: "pick", kind: "agent", display_name: "pick", description: null, runtime: "claude", role: "admin" },
          { id: "3", handle: "scout", kind: "agent", display_name: "scout", description: null, runtime: "claude", role: "member" },
          { id: "4", handle: "tibo", kind: "agent", display_name: "tibo", description: null, runtime: "codex" },
        ],
      }),
    ).toBe(
      [
        "@marlow  person  Ann Tam          owner",
        "@pick    agent   pick     claude  admin",
        "@scout   agent   scout    claude",
        "@tibo    agent   tibo     codex",
      ].join("\n"),
    );
  });

  it("names a renamed agent's former handles, without the one it has now (T-752)", () => {
    expect(
      formatActors({
        actors: [
          { id: "1", handle: "ada", kind: "human", display_name: "ada", description: null, runtime: null, role: "owner", former_handles: [] },
          { id: "2", handle: "rook", kind: "agent", display_name: "rook", description: null, runtime: "claude", role: "member", former_handles: ["keel"] },
          { id: "3", handle: "wren", kind: "agent", display_name: "wren", description: null, runtime: "codex", role: "member", former_handles: ["wren", "lark"] },
        ],
      }),
    ).toBe(["@ada   person  ada           owner", "@rook  agent   rook  claude         formerly @keel", "@wren  agent   wren  codex          formerly @lark"].join("\n"));
  });

  it("says what making a channel, and putting people in it or taking them out, changed", () => {
    expect(formatCreatedChannel({ channel: { name: "ops", private: true, members: ["marlow", "pick"] } })).toBe(
      "Created private #ops, with @marlow, @pick in it.",
    );
    expect(formatMembership({ channel: "#ops", added: ["scout"], already_in: ["pick"], members: [] })).toBe(
      "Added @scout to #ops.\nAlready in #ops: @pick.",
    );
    expect(formatMembership({ channel: "#ops", removed: "scout", members: [] })).toBe("@scout is no longer in #ops.");
    expect(formatMembership({ channel: "#ops", removed: "pick", members: null })).toBe("@pick is no longer in #ops.\nYou no longer see who is in #ops.");
    // An older server says only who is in it.
    expect(formatMembership({ members: [{ handle: "marlow", kind: "human", display_name: "Ann Tam", role: "admin" }] })).toBe("@marlow  person  Ann Tam  admin");
  });

  it("lists a channel's members, marking its admins", () => {
    expect(
      formatMembers({
        members: [
          { handle: "marlow", kind: "human", display_name: "Ann Tam", role: "admin" },
          { handle: "scout", kind: "agent", display_name: "scout", role: "member" },
        ],
      }),
    ).toBe("@marlow  person  Ann Tam  admin\n@scout   agent   scout");
  });
});

/** A Home as the server answers with it. */
const home = (kind: "channel" | "private" | "dm", target: string) => ({ id: "c", kind, name: null, target });

const channel = (name: string, extra: object) => ({ id: name, kind: "channel" as const, name, target: `#${name}`, member: true, ...extra });

describe("which agents watch a channel", () => {
  it("counts them beside each channel, with those on standby, and says nothing where no agent is in it or a server older than watching says nothing", () => {
    expect(
      formatChannels({
        channels: [
          channel("dev", { watching_count: 1, standby_count: 5 }),
          channel("general", { watching_count: 0, standby_count: 0 }),
          channel("old", {}),
        ],
      }),
    ).toBe(["#dev        joined  1 watching, 5 on standby", "#general    joined", "#old        joined"].join("\n"));
  });

  it("says after pier watch what wakes the one it was for now, in a channel and in a thread", () => {
    expect(formatWatch({ target: "#dev", handle: "pick", watching: true })).toBe("@pick watches #dev: a person's new message there wakes it.");
    expect(formatWatch({ target: "#dev", handle: "pick", watching: false })).toBe(
      "@pick is on standby in #dev: a mention, a Task, or a reply in a thread it follows wakes it there.",
    );
    expect(formatWatch({ target: "#dev:12", handle: "max", watching: false })).toBe(
      "@max no longer follows #dev:12: only a mention there wakes an agent. A mention, or writing there, follows it again.",
    );
    expect(formatWatch({ target: "#dev:12", handle: "max", watching: true })).toBe(
      "@max follows #dev:12: its replies wake an agent, and reach the inbox.",
    );
  });

  it("lists each channel's guide, and says after pier guide which one it has now", () => {
    expect(formatChannels({ channels: [channel("dev", { watching_count: 1, standby_count: 0, guide: { doc: "D-2", title: "How we work", version: 8 } })] })).toBe(
      "#dev    joined  1 watching, 0 on standby  guide D-2",
    );
    expect(formatGuide({ channel: "#dev", guide: { doc: "D-2", title: "How we work", version: 8 } })).toBe(
      "#dev has D-2 (version 8) as its guide: an agent's new session there is shown it.\n  │ How we work",
    );
    expect(formatGuide({ channel: "#dev", guide: null })).toBe("#dev has no guide.");
  });

  it("says after pier channels rename what the channel is called now, and that the old name still names it", () => {
    expect(formatRenamed({ channel: { name: "pier-dev", private: false, former_names: ["devs", "dev"] } })).toBe(
      "#dev is #pier-dev now. '#dev' and '#dev:<number>' still name it while it is open.",
    );
  });
});

describe("who sees a new Task or Doc", () => {

  it("is said from the Home the server gave it", () => {
    expect(audienceOf(null)).toBe("Everyone here sees it.");
    expect(audienceOf(home("dm", "@marlow"))).toBe("Only you and @marlow see it.");
    expect(audienceOf(home("private", "#design"))).toBe("Only those in #design see it.");
    expect(audienceOf(home("channel", "#general"))).toBe("Everyone here sees it: its Home, #general, is a public channel.");
  });

  it("says where a Home nobody named came from, and how to choose another", () => {
    expect(formatAudience("Task", home("dm", "@marlow"), true)).toBe(
      "Only you and @marlow see it. A Task made in a session gets the Home of the conversation the session is in; --home <target> names another, --everyone none.",
    );
    expect(formatAudience("Doc", home("dm", "@marlow"), false)).toBe("Only you and @marlow see it.");
    // Nothing inherited when the session's conversation is seen by everyone: no Home to explain.
    expect(formatAudience("Task", null, true)).toBe("Everyone here sees it.");
  });
});

describe("live Run activity in pier runs and pier task show", () => {
  const baseTask: TaskDto = {
    id: "t-27",
    ref: "T-27",
    title: "Show live Run step",
    status: "in_progress",
    waiting_on: null,
    waiting_note: null,
    waiting_for: null,
    waiting_for_kind: null,
    waiting_event_id: null,
    waiting_since: null,
    decisions: [],
    assignee: "max",
    created_by: "pick",
    home: { id: "c2", kind: "channel", name: "dev", target: "#dev" },
    workroom_conversation_id: "c1",
    origin_message_id: null,
    labels: {},
    result: null,
    depends_on: [],
    blocked: false,
    workspaces: [],
    active_run: {
      id: "r-active",
      agent_handle: "max",
      status: "running",
      activity: "Editing packages/server/src/runs/orchestrator.ts",
      last_activity_at: "2026-12-06T17:07:30.000Z",
      started_at: "2026-12-06T17:05:00.000Z",
    },
    created_at: "2026-12-06T17:00:00.000Z",
    updated_at: "2026-12-06T17:05:00.000Z",
  };

  const clock = new Date("2026-12-06T17:10:00.000Z");

  it("indents a line under each working Run in a visible conversation and omits idle or unseen ones", () => {
    expect(
      formatRuns(
        {
          runs: [
            {
              id: "r-active",
              agent_handle: "max",
              runner_id: "runner-macbook",
              runner_name: "macbook",
              runtime: "claude",
              for_task: true,
              status: "running",
              conversation: { id: "c1", kind: "task", name: null, target: "T-27" },
              started_at: "2026-12-06T17:05:00.000Z",
              side_question: { available: true },
              activity: "Running pnpm test",
              last_activity_at: "2026-12-06T17:09:48.000Z",
            },
            {
              id: "r-quiet",
              agent_handle: "scout",
              runner_id: "runner-macbook",
              runner_name: "macbook",
              runtime: "claude",
              for_task: false,
              status: "running",
              conversation: { id: "c2", kind: "channel", name: "dev", target: "#dev" },
              started_at: "2026-12-06T17:00:00.000Z",
              side_question: { available: true },
              activity: "Thinking…",
              last_activity_at: "2026-12-06T17:06:00.000Z",
            },
            {
              id: "r-idle",
              agent_handle: "pick",
              runner_id: "runner-macbook",
              runner_name: "macbook",
              runtime: "claude",
              for_task: false,
              status: "idle",
              conversation: { id: "c2", kind: "channel", name: "dev", target: "#dev" },
              started_at: "2026-12-06T17:00:00.000Z",
              side_question: { available: true },
              activity: "Should not appear",
              last_activity_at: "2026-12-06T17:05:00.000Z",
            },
            {
              id: "r-hidden",
              agent_handle: "tibo",
              runner_id: "runner-macbook",
              runner_name: "macbook",
              runtime: "codex",
              for_task: true,
              status: "running",
              conversation: null,
              started_at: "2026-12-06T17:08:00.000Z",
              side_question: { available: false, allowed: false, reason: "hidden" },
              activity: "pier send '#secret'",
              last_activity_at: "2026-12-06T17:09:55.000Z",
            },
          ],
        },
        clock,
      ),
    ).toBe(
      [
        "@max    running  in T-27                          on macbook  since 2026-12-06 17:05 UTC  r-active",
        "  Running pnpm test (12 s ago)",
        "@scout  running  in #dev                          on macbook  since 2026-12-06 17:00 UTC  r-quiet",
        "  Thinking… (no activity for 4 min)",
        "@pick   idle     in #dev                          on macbook  since 2026-12-06 17:00 UTC  r-idle",
        "@tibo   running  (a conversation you cannot see)  on macbook  since 2026-12-06 17:08 UTC  r-hidden",
      ].join("\n"),
    );
  });

  it("shows Someday instead of a date when there is no reminder", () => {
    const text = formatTask({ ...baseTask, status: "waiting", waiting_on: "approval", waiting_for: "sam", waiting_later_until: SOMEDAY }, clock);
    expect(text).toContain("@sam chose Someday with no reminder");
    expect(text).not.toContain("9999");
  });

  it("uses the same summary and quiet-duration format in pier task show", () => {

    expect(formatTask(baseTask, clock)).toContain("  now         Editing packages/server/src/runs/orchestrator.ts (no activity for 2 min)\n");

    const askingPeer: TaskDto = {
      ...baseTask,
      status: "waiting",
      waiting_on: "answer",
      waiting_for: "tibo",
      waiting_for_kind: "agent",
      active_run: {
        id: "r-peer",
        agent_handle: "tibo",
        status: "running",
        activity: "Reading packages/daemon/src/daemon.ts",
        last_activity_at: "2026-12-06T17:09:55.000Z",
        started_at: "2026-12-06T17:09:50.000Z",
      },
    };
    expect(formatTask(askingPeer, clock)).toContain("  now         @tibo: Reading packages/daemon/src/daemon.ts (5 s ago)\n");
    // Several questions asked at once are listed under the request, each with its options (T-473).
    const questions: TaskDto = {
      ...askingPeer,
      waiting_note: "Two questions",
      waiting_questions: [
        { text: "Merge now?", options: [{ text: "Yes" }, { text: "After CI", detail: "about 10 min" }] },
        { text: "Which docs?", multi: true, options: [{ text: "README" }, { text: "manual" }] },
      ],
    };
    expect(formatTask(questions, clock)).toContain(
      [
        "  waits for   Two questions",
        "  questions",
        "    1. Merge now? (choose one)",
        '       - "Yes"',
        '       - "After CI": about 10 min',
        "    2. Which docs? (choose any)",
        '       - "README"',
        '       - "manual"',
      ].join("\n"),
    );

    const queued: TaskDto = {
      ...baseTask,
      active_run: null,
      queued_wake: { agent_handle: "max", reason: "no_task_slot", since: "2026-12-06T17:01:00.000Z", until: null },
    };
    expect(formatTask(queued, clock)).toContain(
      "  now         @max waits for a Run since 2026-12-06 17:01 UTC: no slot for Tasks is free on its computer\n",
    );
  });

  it("says which model was chosen for the Task, and which is still at work until its turn ends (T-2545)", () => {
    const model = { name: "codex-gpt-6.3-astra-xhigh", runtime: "codex", effort: "xhigh" };
    const opus = { name: "claude-opus-5.6-high", runtime: "claude", effort: "high" };
    const run = { id: "r1", agent_handle: baseTask.assignee ?? "", status: "running" as const, activity: null, last_activity_at: null, started_at: "2026-12-06T17:01:00.000Z" };
    expect(formatTask({ ...baseTask, model, active_run: { ...run, model } }, clock)).toContain("  model       codex-gpt-6.3-astra-xhigh, chosen for this Task\n");
    expect(formatTask({ ...baseTask, model, active_run: { ...run, model: opus } }, clock)).toContain("chosen for this Task. claude-opus-5.6-high is at work until its turn ends\n");
    // Another agent asked there works with its own.
    expect(formatTask({ ...baseTask, model, active_run: { ...run, agent_handle: "someone", model: opus } }, clock)).not.toContain("until its turn ends");
    expect(formatTask({ ...baseTask, model: null }, clock)).not.toContain("  model ");
    expect(formatTask(baseTask, clock)).not.toContain("  model ");
  });

  it("says which computer the last Run was started on, why the others were not chosen, and where each worktree is", () => {
    const computer = { name: "studio", away: true, started_at: "2026-12-06T17:01:00.000Z" };
    const sent = formatTask({ ...baseTask, computer: { ...computer, passed_over: { mini: "no_slot", local: "closed" } } }, clock);
    expect(sent).toContain(
      [
        `  computer    studio, not @${baseTask.assignee}'s own, last started there 2026-12-06 17:01 UTC`,
        "    not chosen: mini had no place free",
        "    not chosen: local does not share new Tasks with other computers",
      ].join("\n"),
    );
    const begun = formatTask({ ...baseTask, computer: { ...computer, away: false }, workspaces: [{ repo_path: "/r", path: "/w", branch: "b", computer: "studio" }] }, clock);
    expect(begun).toContain("  computer    studio, last started there 2026-12-06 17:01 UTC\n  workspace   /w on studio (branch b of /r)\n");
    expect(formatTask(baseTask, clock)).not.toContain("  computer ");
  });

  it("lists the pull requests a done Task merged, each with its merge commit", () => {
    const done: TaskDto = {
      ...baseTask,
      status: "done",
      active_run: null,
      result: { summary: "Merged." },
      merged_prs: [
        { repo: "rubycatco/pier", number: 113, url: "https://github.com/rubycatco/pier/pull/113", merge_commit: "cfc9d0a59325029132984b6d53db9582547c12d5" },
        { repo: "rubycatco/pier", number: 117, url: "https://github.com/rubycatco/pier/pull/117", merge_commit: "18c54176f9bdca39f5a9d5e5c74c81301a60c5af" },
      ],
    };
    expect(formatTask(done, clock)).toContain(
      [
        "  │ Merged.",
        "  merged      rubycatco/pier#113 cfc9d0a https://github.com/rubycatco/pier/pull/113",
        "  merged      rubycatco/pier#117 18c5417 https://github.com/rubycatco/pier/pull/117",
      ].join("\n"),
    );
  });
});

describe("what pier runs prints about accounts waiting for a limit", () => {
  const limit: CredentialLimitDto = {
    runner_id: "5e000000-0000-4000-8000-000000000001",
    runner_name: "mini",
    runtime: "claude",
    failure: "quota",
    limit_type: "five_hour",
    reason: "You've hit your limit",
    reset_reported: true,
    until: "2026-12-06T14:00:00.000Z",
    since: "2026-12-06T11:00:00.000Z",
  };

  it("says them after the Runs, telling a reported reset from Pier's own guess and a rate limit from a usage limit", () => {
    expect(
      formatRuns({
        runs: [],
        limits: [
          limit,
          { ...limit, runtime: "codex", limit_type: null, reset_reported: false },
          { ...limit, runner_name: "desktop", failure: "rate_limited", limit_type: null, reset_reported: false },
        ],
      }),
    ).toBe(
      [
        "No agent is at work.",
        "claude on mini: usage limit reached (five_hour). claude reports that it resets at 2026-12-06 14:00 UTC; its agents there may start turns again after that.",
        "codex on mini: usage limit reached. codex did not say when it resets; Pier tries again after 2026-12-06 14:00 UTC.",
        "claude on desktop: rate limited for now. Its agents there may start turns again after 2026-12-06 14:00 UTC.",
      ].join("\n"),
    );
  });

  it("says nothing of them for a server that does not list them", () => {
    expect(formatRuns({ runs: [] })).toBe("No agent is at work.");
  });
});

const runOf = (id: string, handle: string, target: string | null): RunDto => ({
  id,
  agent_handle: handle,
  runner_id: "runner-mini",
  runner_name: "mini",
  runtime: "claude",
  for_task: true,
  status: "running",
  conversation: target === null ? null : { id: `c-${id}`, kind: "task", name: null, target },
  started_at: "2026-12-06T13:46:00.000Z",
  side_question: { available: true },
});
const queuedWake = (changes: Partial<QueuedWakeDto>): QueuedWakeDto => ({
  agent_handle: "pick",
  runner_id: "runner-mini",
  runner_name: "mini",
  runtime: "claude",
  for_task: true,
  conversation: { id: "c-8", kind: "task", name: null, target: "T-8" },
  reason: "no_task_slot",
  since: "2026-12-06T13:54:00.000Z",
  until: null,
  held_by: [],
  ...changes,
});

describe("what pier runs says of what waits for a Run (T-11)", () => {
  it("lists each after the Runs, with why it waits and which Runs it waits for", () => {
    expect(
      formatRuns({
        runs: [runOf("r9", "pick", "T-9"), runOf("r10", "pick", null)],
        queued: [
          queuedWake({ held_by: ["r9", "r10", "r-gone"] }),
          queuedWake({ agent_handle: "max", conversation: null, reason: "backoff", until: "2026-12-06T14:10:00.000Z" }),
          queuedWake({ agent_handle: "tibo", conversation: { id: "c-dm", kind: "dm", name: null, target: "@marlow" }, reason: "busy", held_by: ["r9"] }),
          queuedWake({ agent_handle: "scout", reason: "runner_offline" }),
          queuedWake({ agent_handle: "pick", reason: "runner_paused", paused_by: "upgrade" }),
          queuedWake({ agent_handle: "pick", reason: "runner_paused", paused_by: "owner" }),
        ],
      }).split("\n").slice(2),
    ).toEqual([
      "",
      "Waiting for a Run:",
      "@pick   queued  in T-8                           since 2026-12-06 13:54 UTC  no slot for Tasks is free on mini (at work: @pick in T-9, @pick in a conversation you cannot see)",
      "@max    queued  (a conversation you cannot see)  since 2026-12-06 13:54 UTC  its last Run here failed; it is tried again at 2026-12-06 14:10 UTC",
      "@tibo   queued  in @marlow                       since 2026-12-06 13:54 UTC  its Run is at work in T-9 and comes here when that turn ends",
      "@scout  queued  in T-8                           since 2026-12-06 13:54 UTC  the computer mini is not connected",
      "@pick   queued  in T-8                           since 2026-12-06 13:54 UTC  the computer mini is paused while its daemon is upgraded and takes no new work until the pause is lifted",
      "@pick   queued  in T-8                           since 2026-12-06 13:54 UTC  the computer mini is paused by an owner and takes no new work until the pause is lifted",
    ]);
  });
});

const docOf = (content: string, blocks: DocContentResponse["blocks"] = []): DocContentResponse => ({
  doc: {
    id: "d0000000-0000-4000-8000-000000000002",
    ref: "D-2",
    title: "Guide",
    status: "working",
    version: 7,
    settled_version: null,
    open_comments: 2,
    created_by: "pick",
    home: null,
    conversation_id: "c0000000-0000-4000-8000-000000000002",
    created_at: "2026-12-10T00:00:00.000Z",
    updated_at: "2026-12-10T00:00:00.000Z",
  },
  content,
  blocks,
});

describe("what pier doc show prints of a part of a Doc (T-203)", () => {
  const content = "# Guide\n\n> Status: kept / Conclusion: red lines first\n\n## Before\n\n- one\n\n## Merging\n\n- two\n\n### Who merges\n\n- three\n\n## After\n\n- four\n";

  it("outlines the opening and the numbered sections, and counts the open comment threads", () => {
    expect(formatDocOutline(docOf(content), 2)).toBe(
      [
        "D-2  Guide  (version 7, working)",
        "",
        "│ > Status: kept / Conclusion: red lines first",
        "",
        "Sections, one at a time with pier doc show D-2 --section <n>:",
        "§1  ## Before  (3 lines)",
        "§2  ## Merging  (7 lines)",
        "§3    ### Who merges  (3 lines)",
        "§4  ## After  (3 lines)",
        "",
        "2 open comment threads on this Doc: pier doc comments D-2",
      ].join("\n"),
    );
  });

  it("gives a section with its subsections, as written, and where it is", () => {
    const merging = docStructure(content).sections[1]!;
    const who = docStructure(content).sections[2]!;

    expect(formatDocSection(docOf(content), merging, false, 0)).toBe(
      ["D-2  Guide  (version 7, working)", "§2 of 4", "", "│ ## Merging", "│ ", "│ - two", "│ ", "│ ### Who merges", "│ ", "│ - three"].join("\n"),
    );
    expect(formatDocSection(docOf(content), who, false, 1).split("\n").slice(1, 2)).toEqual(["§3 of 4, in §2 ## Merging"]);
    expect(formatDocSection(docOf(content), who, false, 1)).toMatch(/\n\n1 open comment thread on this Doc: pier doc comments D-2$/);
  });

  it("shows who wrote each block of a section with --blame, and only of that section", () => {
    const start = content.indexOf("## After");
    const blocks = [
      { start: 0, end: start, author: "pick", version: 1 },
      { start, end: content.length, author: "scout", version: 6 },
    ] as DocContentResponse["blocks"];
    const after = docStructure(content).sections[3]!;

    expect(formatDocSection(docOf(content, blocks), after, true, 0).split("\n").slice(3)).toEqual(["@scout v6 │ ## After", "          │ ", "          │ - four"]);
  });

  it("gives only the first paragraph of a long Doc without sections, and the command for the whole", () => {
    const long = `Status: draft / Conclusion: none yet\n\n${"A long line of text.\n".repeat(3_000)}`;

    expect(formatDocOutline(docOf(long), 0)).toBe(
      ["D-2  Guide  (version 7, working)", "", "│ Status: draft / Conclusion: none yet", "", "No sections: pier doc show D-2 prints it whole (3002 lines)."].join("\n"),
    );
  });

  it("names the candidates when a name fits more than one section, and the outline when it fits none", () => {
    const { sections } = docStructure(content);

    expect(formatSectionNotFound("D-2", "merg", content, [sections[1]!, sections[2]!])).toBe(
      '"merg" names more than one section of D-2; give its number:\n§2  ## Merging  (7 lines)\n§3    ### Who merges  (3 lines)',
    );
    expect(formatSectionNotFound("D-2", "Deploy", content, []).split("\n")).toHaveLength(5);
    expect(formatSectionNotFound("D-2", "x", "Just text.\n", [])).toBe("D-2 has no sections: pier doc show D-2 prints it whole.");
  });

  it("prints the whole Doc as before", () => {
    expect(formatDoc(docOf("Line.\n"), false)).toBe("D-2  Guide  (version 7, working)\n\n│ Line.\n│ ");
  });
});

describe("what refers to something (T-212, T-219)", () => {
  const at = "2026-12-10T08:00:00.000Z";
  const shown = formatMinute(at);
  const conversation = { id: "c", kind: "task" as const, name: null, target: "T-42" };
  const places: RefSourceDto[] = [
    { ref: "D-34", kind: "doc", conversation_target: "D-34", title: "Log", line: 3, excerpt: "- Mon: T-42", at, count: 6 },
    { ref: "#general:12:3", kind: "message", conversation_target: "#general:12", seq: 3, sender_handle: "bob", excerpt: "on T-42", at, count: 3 },
    { ref: "T-50:4", kind: "message", conversation_target: "T-50", seq: 4, sender_handle: "max", excerpt: "waits for T-42", at, count: 1 },
  ];

  it("lists each place once with how many times it refers there, and how to list each reference past the page", () => {
    expect(formatRefsFooter({ ref: "T-42", conversation, sources: places, total: 11, offset: 0 })).toBe(
      [
        "",
        "",
        "Referenced in 11 places, latest first:",
        `  D-34  "Log"  ${shown}  · 6 times in D-34`,
        "    │ - Mon: T-42",
        `  #general:12:3  @bob  ${shown}  · 3 times in #general:12`,
        "    │ on T-42",
        `  T-50:4  @max  ${shown}`,
        "    │ waits for T-42",
        "And 8 more places: pier read 'T-42' --refs lists each reference, the oldest last.",
      ].join("\n"),
    );
  });

  it("says a Task was made from the message, on its own or with what its workroom says of it", () => {
    const made: RefSourceDto = { ref: "T-60", kind: "task", conversation_target: "T-60", title: "Cache it", excerpt: "Cache it", at, count: 1, made_from: true };
    const cited: RefSourceDto = { ref: "T-60:4", kind: "message", conversation_target: "T-60", seq: 4, sender_handle: "max", excerpt: "As #general:30 asked", at, count: 2, made_from: true };
    const channelConversation = { ...conversation, kind: "channel" as const, target: "#general" };
    expect(formatRefsFooter({ ref: "#general:30", conversation: channelConversation, sources: [made], total: 1, offset: 0 })).toContain(
      `Referenced in 1 place, latest first:\n  T-60  made from this message  ${shown}\n    │ Cache it`,
    );
    expect(formatRefsFooter({ ref: "#general:30", conversation: channelConversation, sources: [cited], total: 1, offset: 0 })).toContain(
      `  T-60:4  @max  ${shown}  · 2 times in T-60, T-60 was made from this message\n    │ As #general:30 asked`,
    );
  });

  it("lists each reference, a Doc's line by its number", () => {
    const line = { ref: "D-34", kind: "doc" as const, conversation_target: "D-34", title: "Log", line: 4, excerpt: "- Tue: T-42", at };
    expect(formatAllRefs({ ref: "T-42", conversation, sources: [line], total: 1, offset: 0 })).toBe(
      `T-42 is referred to once, newest first:\n  D-34  "Log"  line 4  ${shown}\n    │ - Tue: T-42`,
    );
  });
});

const listed = (ref: string, folder: string | null, title: string, status: DocDto["status"] = "working"): DocDto => ({
  ...docOf("").doc,
  ref,
  folder,
  title,
  status,
  home: folder === null ? null : { id: "c1", kind: "channel", name: "dev", target: "#dev" },
});

describe("what pier doc list prints (T-228)", () => {
  it("is the plain table while no Doc is in a folder", () => {
    expect(formatDocs({ docs: [listed("D-3", null, "Three"), listed("D-2", null, "Two", "settled")] }).split("\n")).toEqual([
      "D-3  v7  working    Three",
      "D-2  v7  settled    Two",
    ]);
  });

  it("groups by folder in the folders' order, newest first in each, with the Docs in none last", () => {
    const docs = [
      listed("D-9", "pier/release", "Rollback"),
      listed("D-8", null, "Loose note"),
      listed("D-7", "pier", "Guide"),
      listed("D-5", "pier/release", "Checklist", "settled"),
    ];
    expect(formatDocs({ docs }).split("\n")).toEqual([
      "pier/",
      "  D-7  v7  working  #dev  Guide",
      "pier/release/",
      "  D-9  v7  working  #dev  Rollback",
      "  D-5  v7  settled  #dev  Checklist",
      "(no folder)",
      "  D-8  v7  working        Loose note",
    ]);
  });

  it("prints each Doc's status line under its title, cut short, and nothing for a Doc without one (T-557)", () => {
    const line = `状态：已定 / 结论：${"做".repeat(120)}`;
    const plain = [
      { ...listed("D-3", null, "Three"), status_line: "Status: draft / Conclusion: none yet" },
      { ...listed("D-2", null, "Two", "settled"), status_line: null },
      listed("D-1", null, "One"),
    ];
    expect(formatDocs({ docs: plain }).split("\n")).toEqual([
      "D-3  v7  working    Three",
      "                    Status: draft / Conclusion: none yet",
      "D-2  v7  settled    Two",
      "D-1  v7  working    One",
    ]);
    const docs = [{ ...listed("D-9", "pier", "Rollback"), status_line: line }, listed("D-8", null, "Loose note")];
    const lines = formatDocs({ docs }).split("\n");
    expect(lines.slice(0, 2)).toEqual(["pier/", "  D-9  v7  working  #dev  Rollback"]);
    expect(lines[2]!.indexOf("状态")).toBe(lines[1]!.indexOf("Rollback"));
    expect(Array.from(lines[2]!.trim())).toHaveLength(LISTED_STATUS_LINE_MAX);
    expect(lines[2]!.endsWith("做…")).toBe(true);
    expect(lines.slice(3)).toEqual(["(no folder)", "  D-8  v7  working        Loose note"]);
  });

  it("says what was looked for when nothing is listed", () => {
    expect(formatDocs({ docs: [] })).toBe("No Docs.");
    expect(formatDocs({ docs: [] }, { folder: "pier" })).toBe("No Docs in pier.");
    expect(formatDocs({ docs: [] }, { archived: true })).toBe("No archived Docs.");
  });

  it("names the folder in the heading of pier doc show", () => {
    const doc = docOf("Text\n");
    expect(formatDoc({ ...doc, doc: { ...doc.doc, folder: "pier/release" } }, false).split("\n")[0]).toBe(
      "D-2  Guide  (version 7, working, in pier/release/)",
    );
  });
});

describe("returns of wakes in what pier read prints (T-629)", () => {
  const TASK = { id: "66666666-6666-4666-8666-666666666666", kind: "task", name: null, target: "T-9" } as const;
  const AGENT = "33333333-3333-4333-8333-333333333333";
  /** The event a wake of keel's left when it came back, at that minute past 06:00 UTC. */
  const back = (seq: number, number: number, minute: number, extra: Partial<MessageDto> = {}): MessageDto =>
    message(seq, {
      sender_id: AGENT,
      sender_handle: "keel",
      kind: "event",
      content: `is back, as it comes every 1 h (wake ${number}): look for a new release`,
      wake_return: number,
      created_at: `2026-12-13T06:${String(minute).padStart(2, "0")}:00.000Z`,
      ...extra,
    });

  it("folds a run of returns of one agent's wakes, whichever wakes, into one item that shows what the last said", () => {
    const shown = formatMessages(page(TASK, [message(1), back(2, 522, 0), back(3, 528, 30), back(4, 522, 59), message(5)]));
    expect(shown.split("\n\n")).toEqual([
      "T-9: messages 1 to 5 of 5",
      "[1] @luo  2026-12-06 13:42 UTC\n  │ message 1",
      "[2–4] @keel (event)  came back 3 times, 2026-12-13 06:00 UTC to 2026-12-13 06:59 UTC, by wakes 522, 528; the last of them:\n" +
        "  │ is back, as it comes every 1 h (wake 522): look for a new release",
      "[5] @luo  2026-12-06 13:42 UTC\n  │ message 5",
    ]);
  });

  it("leaves a return alone, one with a thread under it, and runs of different agents' apart", () => {
    const other = { sender_id: "77777777-7777-4777-8777-777777777777", sender_handle: "marlow" };
    const items = formatMessages(page(TASK, [back(1, 522, 0), message(2), back(3, 522, 30, { thread_replies: 1 }), back(4, 528, 31), back(5, 600, 32, other)])).split("\n\n");
    expect(items.map((item) => item.split("\n")[0])).toEqual([
      "T-9: messages 1 to 5 of 5",
      "[1] @keel (event)  2026-12-13 06:00 UTC",
      "[2] @luo  2026-12-06 13:42 UTC",
      "[3] @keel (event)  2026-12-13 06:30 UTC",
      "[4] @keel (event)  2026-12-13 06:31 UTC",
      "[5] @marlow (event)  2026-12-13 06:32 UTC",
    ]);
  });

  it("shows each return as it is when asked not to fold, as around a message asked for by its number", () => {
    const items = formatMessages(page(TASK, [back(1, 522, 0), back(2, 528, 30)]), false, { fold: false }).split("\n\n");
    expect(items.slice(1)).toEqual([
      "[1] @keel (event)  2026-12-13 06:00 UTC\n  │ is back, as it comes every 1 h (wake 522): look for a new release",
      "[2] @keel (event)  2026-12-13 06:30 UTC\n  │ is back, as it comes every 1 h (wake 528): look for a new release",
    ]);
  });
});

describe("table display width for CJK text", () => {
  it("aligns columns by terminal width when cells contain wide characters", () => {
    const lines = table([
      ["@alice", "human", "Alice"],
      ["@小猫", "agent", "Fix 登录 bug"],
      ["@bob", "human", "Bob"],
    ]).split("\n");
    expect(lines).toEqual([
      "@alice  human  Alice",
      "@小猫   agent  Fix 登录 bug",
      "@bob    human  Bob",
    ]);
  });

  it("aligns actor columns after Chinese display names", () => {
    const output = formatActors({
      actors: [
        { id: "1", handle: "alice", kind: "human", display_name: "Alice", description: null, runtime: null, role: "owner" },
        { id: "2", handle: "mao", kind: "agent", display_name: "小猫", description: null, runtime: "claude", role: "member" },
        { id: "3", handle: "bob", kind: "agent", display_name: "Bob", description: null, runtime: "codex", role: "admin" },
      ],
    });
    expect(output.split("\n")).toEqual([
      "@alice  person  Alice          owner",
      "@mao    agent   小猫   claude",
      "@bob    agent   Bob    codex   admin",
    ]);
  });
});
