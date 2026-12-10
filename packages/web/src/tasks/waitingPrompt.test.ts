import { describe, expect, it } from "vitest";

import {
  composerPlaceholderForTask,
  requestKeyForTask,
  splitWaitingPrompt,
  visiblePromptLength,
  waitingHeading,
} from "./waitingPrompt.ts";

/** Verbatim waiting reason from T-48 [50], the primary acceptance fixture for T-71. */
const T48_VERBATIM_REASON =
  "PR #81 已就绪，等合并：https://github.com/rubycatco/pier/pull/81 （cf64a33：CI 通过，Codex 代码与安全审查均无问题；真实 Claude 回合门槛已通过）。合并后我关闭 T-48。服务端部署按 D-4 由 @v50 负责；首次从 checkout 迁移需手动停 herdr 里的 daemon，并加 --wait（旧版空闲计时器 1 小时）。";

describe("waitingHeading", () => {
  it("addresses only the named person as 'you' and names the actual event author", () => {
    const answerForTao = {
      status: "waiting",
      waiting_on: "answer",
      waiting_for: "marlow",
      waiting_for_kind: "human",
      waiting_by: "scout",
    } as const;

    expect(waitingHeading(answerForTao, "marlow")).toBe("@scout asks you");
    // Another person (including an owner viewing someone else's question) sees whom it asks, never "you".
    expect(waitingHeading(answerForTao, "alice")).toBe("@scout asks @marlow");

    const approvalForAlice = {
      status: "waiting",
      waiting_on: "approval",
      waiting_for: "alice",
      waiting_for_kind: "human",
      waiting_by: "pick",
    } as const;
    expect(waitingHeading(approvalForAlice, "alice")).toBe("@pick asks for your approval");
    expect(waitingHeading(approvalForAlice, "marlow")).toBe("@pick asks @alice for approval");
  });

  it("falls back to neutral copy when waiting_by is absent rather than guessing assignee, unless a projection sender is known", () => {
    const legacy = {
      status: "waiting",
      waiting_on: "answer",
      waiting_for: "marlow",
      waiting_for_kind: "human",
      waiting_by: null,
    } as const;
    expect(waitingHeading(legacy, "marlow")).toBe("Waiting for your answer");
    expect(waitingHeading(legacy, "marlow", "scout")).toBe("@scout asks you");
    expect(waitingHeading({ ...legacy, waiting_on: "approval" }, "marlow")).toBe("Waiting for your approval");
    expect(waitingHeading({ ...legacy, waiting_for: "alice" }, "marlow")).toBe("Waiting for an answer from @alice");
  });

  it("formats agent-to-agent questions and external waits cleanly", () => {
    expect(
      waitingHeading(
        {
          status: "waiting",
          waiting_on: "answer",
          waiting_for: "tibo",
          waiting_for_kind: "agent",
          waiting_by: "max",
        },
        "marlow",
      ),
    ).toBe("@max asks @tibo");

    expect(
      waitingHeading(
        {
          status: "waiting",
          waiting_on: "external",
          waiting_for: null,
          waiting_for_kind: null,
          waiting_by: "scout",
        },
        "marlow",
      ),
    ).toBe("@scout waits on something outside Pier");
  });
});

describe("splitWaitingPrompt", () => {
  it("shows in full what the server is to do once approved: every value, and the Runs it ends", () => {
    const note = "Change agent @pick:\n- runner: mini → local\n- Runs it ends: r1, those between turns.";
    expect(splitWaitingPrompt(note, { whole: true })).toEqual({ headline: note, full: note, hasMore: false });
    expect(splitWaitingPrompt(note).hasMore).toBe(true);
  });

  it("returns nulls for empty or whitespace-only notes", () => {
    expect(splitWaitingPrompt(null)).toEqual({ headline: null, full: null, hasMore: false });
    expect(splitWaitingPrompt("   \n\t  ")).toEqual({ headline: null, full: null, hasMore: false });
  });

  it("keeps a concise first-line request and reply instruction intact without unnecessary expansion", () => {
    const shortPrompt = "要我合并 [PR #81](https://github.com/rubycatco/pier/pull/81) 吗？点 Answer，回『可以合并』即可。";
    expect(splitWaitingPrompt(shortPrompt)).toEqual({
      headline: shortPrompt,
      full: shortPrompt,
      hasMore: false,
    });

    // Long GitHub diff URLs do not inflate visible length into splitting a concise single-line request.
    const diffUrlPrompt =
      "Ready for review at https://github.com/rubycatco/pier/pull/99/files#diff-0123456789abcdef0123456789abcdef0123456789abcdef";
    expect(visiblePromptLength(diffUrlPrompt)).toBeLessThanOrEqual(60);
    expect(splitWaitingPrompt(diffUrlPrompt)).toEqual({
      headline: diffUrlPrompt,
      full: diffUrlPrompt,
      hasMore: false,
    });
  });

  it("shows the first line upfront and collapses subsequent background lines", () => {
    const multiLine = [
      "要我合并 [PR #81](https://github.com/rubycatco/pier/pull/81) 吗？点 Answer，回『可以合并』即可。",
      "",
      "- 最新提交 cf64a33：CI 与 Codex 审查均通过",
      "- 服务端部署按 D-4 交给 v50",
    ].join("\n");

    expect(splitWaitingPrompt(multiLine)).toEqual({
      headline: "要我合并 [PR #81](https://github.com/rubycatco/pier/pull/81) 吗？点 Answer，回『可以合并』即可。",
      full: multiLine,
      hasMore: true,
    });
  });

  it("extracts the merge request and PR link from the T-48 [50] single-line wall of text while folding CI and deployment details", () => {
    const split = splitWaitingPrompt(T48_VERBATIM_REASON);
    expect(split).toEqual({
      headline: "PR #81 已就绪，等合并：https://github.com/rubycatco/pier/pull/81",
      full: T48_VERBATIM_REASON,
      hasMore: true,
    });
  });

  it("preserves parenthetical URLs and combines a short reply instruction sentence even when followed by a long single-line paragraph", () => {
    const urlInParensWithTail =
      "请确认我可以合并 PR #81（https://github.com/rubycatco/pier/pull/81）。回『可以合并』后我来合。最新提交 cf64a33 的 CI 与 Codex 审查均已通过，合并后服务端部署按 D-4 流程交接，首次迁移需停掉旧进程并附带 --wait 参数。";
    expect(splitWaitingPrompt(urlInParensWithTail)).toEqual({
      headline: "请确认我可以合并 PR #81（https://github.com/rubycatco/pier/pull/81）。回『可以合并』后我来合。",
      full: urlInParensWithTail,
      hasMore: true,
    });
  });

  it("never slices inside Markdown links, inline code, or fenced code blocks on punctuation-free run-on lines", () => {
    const runOn =
      "Please check [PR #81](https://github.com/rubycatco/pier/pull/81) and `pier daemon upgrade --wait 90` before rollout, together with the staging smoke logs, canary metrics, rollback verification checklist, and post-deploy runner health checks across every active daemon";
    const split = splitWaitingPrompt(runOn);
    expect(split.hasMore).toBe(true);
    expect(split.headline).toContain("[PR #81](https://github.com/rubycatco/pier/pull/81)");
    expect(split.headline).toContain("`pier daemon upgrade --wait 90`");
    expect(split.headline?.endsWith("…")).toBe(true);

    const codeOnly = "```bash\npier task block T-48 --on answer\n```";
    expect(splitWaitingPrompt(codeOnly)).toEqual({
      headline: "`pier task block T-48 --on answer`",
      full: codeOnly,
      hasMore: true,
    });
  });

  it("preserves Markdown reference-link definitions referenced by a collapsed headline", () => {
    const withBackground = [
      "Please merge [PR #81][pr.v2] and check [CI][]; reply 'merged' when done.",
      "",
      "- Staging smoke test passed on commit cf64a33",
      "",
      "[pr.v2]: https://github.com/rubycatco/pier/pull/81",
      "[ci]: https://github.com/rubycatco/pier/actions/runs/42",
      "[unused]: https://example.com/unused",
    ].join("\n");

    expect(splitWaitingPrompt(withBackground)).toEqual({
      headline: [
        "Please merge [PR #81][pr.v2] and check [CI][]; reply 'merged' when done.",
        "",
        "[pr.v2]: https://github.com/rubycatco/pier/pull/81",
        "[ci]: https://github.com/rubycatco/pier/actions/runs/42",
      ].join("\n"),
      full: withBackground,
      hasMore: true,
    });

    // When the remaining lines are solely reference definitions for the first line, no expand toggle is needed.
    const refOnly = [
      "Please merge [PR #81].",
      "",
      "[pr #81]: https://github.com/rubycatco/pier/pull/81",
    ].join("\n");
    expect(splitWaitingPrompt(refOnly)).toEqual({
      headline: refOnly,
      full: refOnly,
      hasMore: false,
    });
  });
});

describe("composerPlaceholderForTask and requestKeyForTask", () => {
  it("tells the person answering or deciding to use the Task controls above rather than the chat composer", () => {
    const marlow = { kind: "human", handle: "marlow", role: "owner" } as const;
    const alice = { kind: "human", handle: "alice", role: "member" } as const;

    const waitingAnswer = {
      status: "waiting",
      waiting_on: "answer",
      waiting_for: "marlow",
      waiting_for_kind: "human",
    } as const;
    expect(composerPlaceholderForTask(waitingAnswer, marlow, "T-48")).toBe(
      "Ask a follow-up (use Answer above to reply)",
    );
    expect(composerPlaceholderForTask(waitingAnswer, alice, "T-48")).toBe("Message T-48");

    const waitingApproval = {
      status: "waiting",
      waiting_on: "approval",
      waiting_for: "alice",
      waiting_for_kind: "human",
    } as const;
    // Both Alice and the workspace owner can decide an approval.
    expect(composerPlaceholderForTask(waitingApproval, alice, "T-48")).toBe(
      "Comment here (use Approve or Decline above)",
    );
    expect(composerPlaceholderForTask(waitingApproval, marlow, "T-48")).toBe(
      "Comment here (use Approve or Decline above)",
    );

    expect(requestKeyForTask({ waiting_event_id: "evt-1", waiting_note: "Merge?" })).toBe("evt-1");
    expect(requestKeyForTask({ waiting_event_id: null, waiting_note: "Merge?" })).toBe("Merge?");
  });
});
