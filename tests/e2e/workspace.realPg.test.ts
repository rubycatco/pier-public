/**
 * A Task's worktree from end to end: the agent asks for it with the built
 * `pier` command, the daemon makes it with git, the server records it, and
 * once the Task is closed the daemon removes it or says why it did not.
 * Nothing is faked but the model.
 */

import { existsSync } from "node:fs";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { commitFile, git, makeRepository } from "../../packages/daemon/src/workspaces/testing.ts";
import { messagesOf } from "../../packages/server/src/db/testing.ts";
import type { TaskDto } from "../../packages/shared/src/protocol/index.ts";
import { eventually, startStack, type AgentTurn, type Stack } from "./stack.ts";

let stack: Stack;
let scratch: string;
let repo: string;
beforeEach(async () => {
  scratch = await realpath(await mkdtemp(join(tmpdir(), "pier-workspace-")));
  repo = await makeRepository(join(scratch, "app"));
});
afterEach(async () => {
  await stack.close();
  await rm(scratch, { recursive: true, force: true });
});

const shown = async (ref: string) => (JSON.parse((await stack.asOwner("task", "show", ref, "--json")).stdout) as { task: TaskDto }).task;
const until = (ref: string, what: string, holds: (task: TaskDto) => boolean) =>
  eventually(async () => {
    const task = await shown(ref);
    return holds(task) ? task : undefined;
  }, `${ref} ${what}`);
const give = async (title: string): Promise<string> => {
  const created = await stack.asOwner("task", "create", title, "--assign", `@${stack.workspace.agent.handle}`);
  expect([created.code, created.stderr]).toEqual([0, ""]);
  return /^Created (T-\d+)/m.exec(created.stdout)?.[1] ?? "";
};
const record = async (task: TaskDto) =>
  (await messagesOf(stack.database.db, task.workroom_conversation_id)).map((message) => message.content);
const taskOf = (agent: AgentTurn) => /<pier-task ref="(T-\d+)"/.exec(agent.turn.input)?.[1];
/** `pier task workspace` as the agent runs it, and the directory it names. */
async function workspaceOf(agent: AgentTurn): Promise<{ readonly path: string; readonly said: string }> {
  const answered = await agent.pier("task", "workspace", repo);
  expect([answered.code, answered.stderr]).toEqual([0, ""]);
  return { path: /^T-\d+ works in (.+)$/m.exec(answered.stdout)?.[1] ?? "", said: answered.stdout };
}

describe("a Task's worktree", () => {
  it("keeps two Tasks on one repository apart, and leaves each one's commits on a branch when the Task is done", async () => {
    const said = new Map<string, string>();
    const { promise: bothThere, resolve: arrived } = Promise.withResolvers<void>();
    stack = await startStack({
      agent: async (agent) => {
        const ref = taskOf(agent);
        if (ref === undefined) return;
        await agent.pier("task", "claim", ref);
        const workspace = await workspaceOf(agent);
        said.set(ref, workspace.said);
        // Both are in the repository at once before either changes it.
        if (said.size === 2) arrived();
        await bothThere;
        await commitFile(workspace.path, "src/clock.ts", `// changed for ${ref}\n`);
        await agent.pier("task", "done", ref, "Changed", "the", "clock.");
      },
    });

    const refs = [await give("Change the clock one way"), await give("Change the clock another way")];
    const done = await Promise.all(
      refs.map((ref) => until(ref, "to be done and its worktree gone", (task) => task.status === "done" && task.workspaces.length === 0)),
    );

    for (const ref of refs) {
      const path = /works in (.+)$/m.exec(said.get(ref) ?? "")?.[1] ?? "";
      expect(path).toMatch(new RegExp(`/pier/worktrees/${ref}/app$`));
      // The repository has no remote: the branch starts where the main checkout is.
      expect(said.get(ref)).toMatch(
        new RegExp(`  branch      pier/${ref}\\n  repository  ${repo}\\n  starts at   the main checkout's HEAD: [0-9a-f]{10} .+\\n\\nIt is a new checkout`),
      );
      expect(existsSync(path)).toBe(false);
      expect(await git(repo, "show", `pier/${ref}:src/clock.ts`)).toBe(`// changed for ${ref}`);
    }
    // The main checkout is as it was, and nothing was merged into it.
    expect(await git(repo, "branch", "--format", "%(refname:short)")).toBe(`main\n${refs.map((ref) => `pier/${ref}`).join("\n")}`);
    expect(await readFile(join(repo, "src", "clock.ts"), "utf8")).toBe("export const now = () => Date.now();\n");
    expect(await git(repo, "status", "--porcelain")).toBe("");
    expect((await git(repo, "worktree", "list", "--porcelain")).match(/^worktree /gm)).toHaveLength(1);

    for (const task of done) {
      const told = await record(task);
      expect(told.filter((line) => line.startsWith("works in "))).toEqual([
        expect.stringMatching(new RegExp(`^works in .*/worktrees/${task.ref}/app, on branch pier/${task.ref} of ${repo}$`)),
      ]);
      expect(told.at(-1)).toMatch(new RegExp(`^the worktree at .*/worktrees/${task.ref}/app was removed; its branch pier/${task.ref} stays in ${repo}$`));
    }
    // Some dozen git commands and two Runs: about 2.5 s alone, near 5 s beside the whole suite on a laptop.
  }, 15_000);

  it("is kept when the Task is taken away with work in it that is not committed, and is where the Task goes on when it is reopened", async () => {
    const inputs: string[] = [];
    const answers: string[] = [];
    const { promise: wrote, resolve: hasWritten } = Promise.withResolvers<string>();
    stack = await startStack({
      agent: async (agent) => {
        const ref = taskOf(agent);
        if (ref === undefined) return;
        inputs.push(agent.turn.input);
        await agent.pier("task", "claim", ref);
        const workspace = await workspaceOf(agent);
        answers.push(workspace.said);
        if (inputs.length === 1) {
          await writeFile(join(workspace.path, "notes.txt"), "half done\n");
          hasWritten(workspace.path);
          // At work until the Run is stopped.
          await new Promise(() => undefined);
        }
        await commitFile(workspace.path, "notes.txt", `${await readFile(join(workspace.path, "notes.txt"), "utf8")}and finished\n`);
        await agent.pier("task", "done", ref, "Finished", "the", "notes.");
      },
    });
    const page = await stack.listen(stack.workspace.owner.token);
    const computer = `laptop-${stack.workspace.owner.handle}`;
    const ref = await give("Write the notes");
    const path = await wrote;

    expect((await stack.asOwner("task", "update", ref, "--status", "canceled")).code).toBe(0);
    const told = `the worktree at ${path} was left in place because it has changes that are not committed`;
    const canceled = await eventually(async () => {
      const task = await shown(ref);
      return (await record(task)).includes(told) ? task : undefined;
    }, "the workroom to be told that the worktree was kept");
    expect(canceled.workspaces).toEqual([{ repo_path: repo, path, branch: `pier/${ref}`, computer }]);
    // An open page heard of each change to the Task: made, claimed, given a worktree, canceled; and then
    // of the one nobody asked for over the API, when the daemon said what became of the worktree.
    await eventually(
      async () => (page.filter((frame) => frame.type === "task:updated").length >= 5 ? true : undefined),
      "the page to hear that the Task's worktree was settled",
    );
    expect(await readFile(join(path, "notes.txt"), "utf8")).toBe("half done\n");
    // News for the owner, who made the Task: there is work on their disk that is in no commit.
    expect((await stack.asOwner("inbox")).stdout).toContain(ref);
    expect((await stack.asOwner("task", "show", ref)).stdout).toContain(`  workspace   ${path} on ${computer} (branch pier/${ref} of ${repo})`);

    // Reopened, the Task gets a new Run, which is shown the workspace and finds its work there.
    expect((await stack.asOwner("task", "update", ref, "--status", "todo")).code).toBe(0);
    await until(ref, "to be done and its worktree gone", (task) => task.status === "done" && task.workspaces.length === 0);

    expect(inputs).toHaveLength(2);
    expect(inputs[1]).toContain(`\nWorkspace: ${path} on ${computer} (branch pier/${ref} of ${repo})\n`);
    expect(answers[1]).toContain(`${ref} had this worktree already. It is as it was left.`);
    expect(existsSync(path)).toBe(false);
    expect(await git(repo, "show", `pier/${ref}:notes.txt`)).toBe("half done\nand finished");
  });

  it("is not done while its pull request is open, from the agent's `pier task done` or the owner's `update --status done`", async () => {
    const asked: unknown[] = [];
    let open = true;
    const pr33 = {
      repo: "rubycatco/pier",
      number: 33,
      url: "https://github.com/rubycatco/pier/pull/33",
      draft: false,
      mergeable: "CONFLICTING",
      head_ref: "pier/T-12",
      matched_by: "branch" as const,
    };
    const tried: { code: number; stdout: string; stderr: string }[] = [];
    // Longer than a link may be: only the links in it are sent on to the daemon.
    const conclusion = `Done. ${"Said at length. ".repeat(50)}PR: ${pr33.url}`;
    stack = await startStack({
      daemon: {
        // GitHub as this machine's gh would read it, with #33 open until it is merged.
        readPrs: async (request) => {
          asked.push(request);
          return open ? { open_prs: [pr33], merged_prs: [] } : { open_prs: [], merged_prs: [{ repo: pr33.repo, number: 33, url: pr33.url, merge_commit: "c".repeat(40) }] };
        },
      },
      agent: async (agent) => {
        const ref = taskOf(agent);
        if (ref === undefined || tried.length > 0) return;
        await agent.pier("task", "claim", ref);
        await commitFile((await workspaceOf(agent)).path, "src/clock.ts", "// changed\n");
        tried.push(await agent.pier("task", "done", ref, conclusion));
      },
    });

    const ref = await give("Complete @ handles");
    const refused = await eventually(async () => tried[0], "the agent to have tried to finish");
    expect(refused.code).toBe(1);
    expect(refused.stdout).toContain(`${ref} is not done: its pull request is not merged yet:\n  rubycatco/pier#33 (open, has conflicts) ${pr33.url}`);
    expect(refused.stdout).toContain(`pier task block ${ref} --on approval --reason "May I merge PR #33 (${pr33.url})? Approve and I merge it."`);
    expect(asked).toEqual([{ type: "task:prs_request", request_id: expect.any(String), task_ref: ref, workspaces: [{ repo_path: repo, branch: `pier/${ref}` }], links: [pr33.url], since: expect.any(String) }]);

    // The owner from the terminal, as the board would: refused alike, and the Task and its worktree stay.
    const fromTerminal = await stack.asOwner("task", "update", ref, "--status", "done");
    expect(fromTerminal.code).toBe(1);
    expect(fromTerminal.stdout).toContain("rubycatco/pier#33 (open, has conflicts)");
    const task = await shown(ref);
    expect(task.status).toBe("in_progress");
    expect(task.workspaces).toHaveLength(1);
    expect(existsSync(task.workspaces[0]!.path)).toBe(true);

    // Merged: done, and the worktree goes as it always did.
    open = false;
    expect((await stack.asOwner("task", "done", ref, "Merged as #33.")).code).toBe(0);
    await until(ref, "to be done and its worktree gone", (each) => each.status === "done" && each.workspaces.length === 0);
    // It keeps the pull request it merged, and `pier task show` names it.
    expect((await stack.asOwner("task", "show", ref)).stdout).toContain(`  merged      rubycatco/pier#33 ccccccc ${pr33.url}`);
  }, 15_000);

  it("is not for a session that is not a Task's, nor for a person's terminal", async () => {
    let refusal: { code: number; stderr: string } | undefined;
    stack = await startStack({
      agent: async (agent) => {
        if (agent.conversation === undefined) return;
        refusal = await agent.pier("task", "workspace", repo);
        await agent.say(agent.conversation, "done");
      },
    });

    await stack.asOwner("send", stack.channel, `@${stack.workspace.agent.handle} make a workspace`);
    const answered = await eventually(async () => refusal, "the agent to have asked");

    expect(answered.code).toBe(1);
    expect(answered.stderr).toContain("A workspace is made for a Task, in the Task's own session.");
    const fromTerminal = await stack.asOwner("task", "workspace", repo);
    expect(fromTerminal.code).toBe(2);
    expect(fromTerminal.stderr).toContain("pier task workspace works in a Task's own session");
    expect((await git(repo, "worktree", "list", "--porcelain")).match(/^worktree /gm)).toHaveLength(1);
  });
});
