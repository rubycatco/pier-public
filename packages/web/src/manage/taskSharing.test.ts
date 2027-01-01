import { describe, expect, it } from "vitest";
import type { ClaudeAccountReport, RunnerDto } from "@pier/shared/protocol";

import { sharesTasks, taskSharing } from "./taskSharing.ts";

const ready = { status: "ok" as const, models: [] };
const signedOut = { status: "unavailable" as const, reason: "Not signed in.", signed_out: true as const };
const timedOut = { status: "unavailable" as const, reason: "It took too long to list its models." };

const computer = (name: string, repositories: readonly string[] | null | undefined, more: Partial<RunnerDto> = {}): RunnerDto => ({
  id: `id-${name}`, name, online: true, created_at: "", connected_at: "", agents: [], version: null, build_sha: null, speaks: true, pause: null,
  accepts_work: true, task_slots: 4, runtimes: { claude: ready, codex: ready }, machine: { memory: null, disk: null }, open: true, repositories, ...more,
});

/** What the page says of `here`, with the others beside it. */
const told = (here: RunnerDto, ...others: RunnerDto[]) => {
  const { works, moves, missing } = taskSharing(here, [...others, here]);
  return [works ? "works" : "no effect", ...moves, ...missing];
};

const old = (which: string) => `The daemon on ${which} does not say which repositories it has. Run \`pier daemon upgrade\` on it.`;

describe("sharing new Tasks between computers", () => {
  it("is off unless the server says it is on, also on a server that does not know it", () => {
    expect([true, false, undefined].map((open) => sharesTasks({ open }))).toEqual([true, false, false]);
  });

  it("names the repositories of each pair of computers, whether or not this one shares yet", () => {
    const mini = computer("mini", ["pier", "webapp"]);
    const expected = ["works", "New Claude and Codex Tasks in `pier` and `webapp` can start here or on laptop."];
    expect(told(mini, computer("laptop", ["webapp", "pier", "docs"]))).toEqual(expected);
    expect(told({ ...mini, open: false }, computer("laptop", ["webapp", "pier", "docs"]))).toEqual(expected);
    expect(told(mini, computer("laptop", ["pier"]), computer("studio", ["webapp"]), computer("closed", ["pier"], { open: false }))).toEqual([
      "works",
      "New Claude and Codex Tasks in `pier` can start here or on laptop.",
      "New Claude and Codex Tasks in `webapp` can start here or on studio.",
    ]);
  });

  it("says what is missing: another computer, a repository on both, a list, or a daemon that has one", () => {
    const mini = computer("mini", ["webapp"]);
    const alone = "No other computer shares new Tasks. Turn it on for one more.";
    expect(told(mini)).toEqual(["no effect", alone]);
    expect(told(mini, computer("laptop", ["webapp"], { open: false }), computer("old", undefined, { open: undefined }))).toEqual(["no effect", alone]);
    expect(told(mini, computer("laptop", ["pier", "docs"]))).toEqual([
      "no effect",
      "No repository is listed on both this computer and laptop. Here: `webapp`. On laptop: `pier` and `docs`. Add one to `~/.pier/task-repos.json` so that both list it.",
    ]);
    const none = "lists no repository that Tasks can start in. The list is `~/.pier/task-repos.json` on it.";
    expect(told(computer("mini", []), computer("laptop", ["pier"]))).toEqual(["no effect", `This computer ${none}`]);
    expect(told(mini, computer("laptop", []))).toEqual(["no effect", `laptop ${none}`]);
    expect(told(computer("mini", null))).toEqual(["no effect", old("this computer"), alone]);
    expect(told(mini, computer("laptop", null))).toEqual(["no effect", old("laptop")]);
  });

  it("still says what keeps one computer out while Tasks move to another", () => {
    expect(told(computer("mini", ["pier"]), computer("laptop", ["pier"]), computer("studio", ["docs"]))).toEqual([
      "works",
      "New Claude and Codex Tasks in `pier` can start here or on laptop.",
      "No repository is listed on both this computer and studio. Here: `pier`. On studio: `docs`. Add one to `~/.pier/task-repos.json` so that both list it.",
    ]);
  });

  it("puts a runtime that is off on the computer that cannot take its Tasks: the other way still works", () => {
    const mini = computer("mini", ["pier"]);
    const laptop = computer("laptop", ["pier"], { disabled_runtimes: ["claude"] });
    expect(told(mini, laptop)).toEqual([
      "works",
      "This computer and laptop both list `pier`.",
      "For `pier`, laptop can run only Codex Tasks. Claude is off there.",
    ]);
    expect(told(laptop, mini)).toEqual([
      "works",
      "This computer and mini both list `pier`.",
      "For `pier`, this computer can run only Codex Tasks. Claude is off here.",
    ]);
  });

  it("says why a runtime cannot be used there: off, not signed in, or only unavailable", () => {
    const here = computer("mini", ["pier"]);
    const of = (more: Partial<RunnerDto>) => told(here, computer("laptop", ["pier"], more)).slice(2);
    expect(of({ runtimes: { claude: signedOut, codex: ready } })).toEqual(["For `pier`, laptop can run only Codex Tasks. Claude is not signed in there."]);
    expect(of({ runtimes: { claude: ready, codex: timedOut } })).toEqual(["For `pier`, laptop can run only Claude Tasks. Codex is unavailable there."]);
    expect(of({ runtimes: { claude: ready } })).toEqual(["For `pier`, laptop can run only Claude Tasks. Codex is unavailable there."]);
    expect(of({ runtimes: { claude: signedOut }, disabled_runtimes: ["codex"] })).toEqual([
      "For `pier`, laptop can run no Tasks from other computers. Claude is not signed in there and Codex is off there.",
    ]);
    expect(of({ runtimes: null })).toEqual([]);
    // Signed in to Claude with an account of its own folder only.
    const team: ClaudeAccountReport = { name: "team", who: "t1" };
    expect(of({ runtimes: { claude: signedOut, codex: ready }, claude_accounts: { supported: true, default_account: null, accounts: [team] } })).toEqual([]);
    expect(of({ runtimes: { claude: signedOut, codex: ready }, claude_accounts: { supported: true, default_account: null, accounts: [{ ...team, problem: "signed_out" }] } })).toHaveLength(1);
  });

  it("never says that Tasks can start on a computer that takes none, while they still go the other way", () => {
    const mini = computer("mini", ["pier"]);
    const full = computer("laptop", ["pier"], { task_slots: 0 });
    expect(told(mini, full)).toEqual(["works", "This computer and laptop both list `pier`.", "laptop takes no new Tasks. Its Task slots are set to 0."]);
    expect(told(full, mini)).toEqual(["works", "This computer and mini both list `pier`.", "This computer takes no new Tasks. Its Task slots are set to 0."]);
    expect(told(mini, full, computer("studio", ["pier"]))).toEqual([
      "works",
      "This computer and laptop both list `pier`.",
      "New Claude and Codex Tasks in `pier` can start here or on studio.",
      "laptop takes no new Tasks. Its Task slots are set to 0.",
    ]);
  });

  it("has no effect only when neither end of any pair can take a Task until somebody changes that", () => {
    const neither: Partial<RunnerDto> = { disabled_runtimes: ["claude", "codex"] };
    const off = computer("mini", ["pier"], neither);
    expect(told(off, computer("laptop", ["pier"], neither))).toEqual([
      "no effect",
      "This computer and laptop both list `pier`.",
      "For `pier`, laptop can run no Tasks from other computers. Claude and Codex are off there.",
      "For `pier`, this computer can run no Tasks from other computers. Claude and Codex are off here.",
    ]);
    const works = (...others: RunnerDto[]) => told(off, ...others)[0];
    expect(works(computer("laptop", ["pier"], { task_slots: 0 }))).toBe("no effect");
    expect(works(computer("laptop", ["pier"], { task_slots: 0 }), computer("studio", ["pier"]))).toBe("works");
    // What did not answer in time may do so at the next look.
    expect(works(computer("laptop", ["pier"], { runtimes: { claude: timedOut, codex: timedOut } }))).toBe("works");
    expect(works(computer("laptop", ["pier"], { online: false }))).toBe("works");
  });

  it("says that a computer is away or paused, which passes by itself", () => {
    const here = computer("mini", ["pier"]);
    const pause = { by: "owner", since: "", reason: "" } as unknown as NonNullable<RunnerDto["pause"]>;
    expect(told(here, computer("laptop", ["pier"], { online: false }))).toEqual([
      "works", "New Claude and Codex Tasks in `pier` can start here or on laptop.", "laptop is offline. No new Task starts there until it is back.",
    ]);
    expect(told({ ...here, pause }, computer("laptop", ["pier"])).slice(2)).toEqual(["This computer is paused. No new Task starts here until it is resumed."]);
  });
});
