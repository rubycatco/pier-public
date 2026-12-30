/**
 * Several Claude accounts on one computer, on the page in WebKit (T-2323): Computers → Account limits has a card for
 * each and changes the default once its owner has confirmed, and an agent's settings say which account it uses.
 *
 * No daemon is connected here, so what one reports (the accounts, their usage) and what the server does with a choice
 * are played by the routes below; the server's own part is in runs/claudeAccounts.test.ts.
 */

import type { Page, Route } from "playwright";
import { expect } from "vitest";

import { createActor, joinConversation, type TestActor } from "../packages/server/src/db/testing.ts";
import { type AgentClaudeAccountDto, type AgentDetailsResponse, type ClaudeAccountRef, type ClaudeAccountReport, type CredentialLimitDto, type ManagedAgentsResponse, type QueuedWakeDto, type RunDto, type RunnersResponse } from "../packages/shared/src/protocol/index.ts";
import { describeWeb, webTest as it } from "./web/harness.ts";

const NAME = "workstation-local";
const addAccountCommand = "mkdir -p /home/ada/.pier/runtimes/claude/work && CLAUDE_CONFIG_DIR=/home/ada/.pier/runtimes/claude/work claude auth login";
const own: ClaudeAccountReport = { name: "computer", who: "c1", email: "ada@example.com" };
const team: ClaudeAccountReport = { name: "team", who: "t1", email: "ada@keel.example", organization: "Keel" };
const spare: ClaudeAccountReport = { name: "spare", who: "s1" };

interface World {
  readonly runnerId: string;
  accounts: readonly ClaudeAccountReport[];
  fallback: ClaudeAccountRef | null;
  /** By the agent's handle; how each stands is left out as an older server would, unless a test says it. */
  chosen: Record<string, readonly AgentClaudeAccountDto[]>;
  /** More Runs, and what waits for one. */
  runs: readonly RunDto[];
  queued: readonly QueuedWakeDto[];
  /** Until when the account "team" waits. */
  teamUntil: string | undefined;
  /** What the page asked to change, in order. */
  readonly sent: { readonly path: string; readonly body: unknown }[];
  /** The accounts whose usage it asked for. */
  readonly read: (string | null)[];
}

const ref = ({ name, who }: ClaudeAccountReport): ClaudeAccountRef => ({ name, who: who! });
const world = (runnerId: string, more: Partial<World> = {}): World => ({ runnerId, accounts: [own, team, spare], fallback: null, chosen: {}, runs: [], queued: [], teamUntil: undefined, sent: [], read: [], ...more });

/** A Run at work on an account; none is named for the computer's own sign-in. */
const atWork = (runnerId: string, handle: string, account?: string): RunDto => ({
  id: "5e000000-0000-4000-8000-0000000000bb", agent_handle: handle, runner_id: runnerId, runner_name: NAME, runtime: "claude", ...(account === undefined ? {} : { account }), for_task: false,
  status: "running", conversation: null, started_at: new Date().toISOString(), side_question: { available: false, allowed: false, reason: "" },
});

/** The server's own answer with something of it changed. */
async function answer<T>(route: Route, change: (json: T) => unknown): Promise<void> {
  const response = await route.fetch();
  await route.fulfill({ response, json: change((await response.json()) as T) });
}

/** What the server lists at `path`, asked with the sign-in of a request it was not to get. */
const listed = async <T>(route: Route, path: string): Promise<T> =>
  (await (await route.fetch({ url: new URL(path, route.request().url()).href, method: "GET", postData: "" })).json()) as T;

async function play(page: Page, now: World): Promise<void> {
  const as = (runner: RunnersResponse["runners"][number]) => ({
    ...runner,
    online: true,
    accepts_work: true,
    runtimes: { claude: { status: "ok", models: [] }, codex: { status: "ok", models: [] } },
    claude_accounts: { supported: true, directory: "/home/ada/.pier/runtimes/claude", default_account: now.fallback, accounts: now.accounts },
  });
  const withAccounts = (json: ManagedAgentsResponse) => ({ ...json, agents: json.agents.map((agent) => ({ ...agent, claude_accounts: now.chosen[agent.handle] ?? [] })) });
  await page.route((url) => url.pathname === "/api/runners", (route) => answer<RunnersResponse>(route, (json) => ({ ...json, runners: json.runners.map(as) })));
  await page.route((url) => /^\/api\/runners\/[^/]+$/.test(url.pathname), async (route) => {
    if (route.request().method() !== "PATCH") return route.fallback();
    const body = route.request().postDataJSON() as { claude_default_account: ClaudeAccountRef | null };
    now.sent.push({ path: "runner", body });
    now.fallback = body.claude_default_account;
    await route.fulfill({ json: { runner: as((await listed<RunnersResponse>(route, "/api/runners")).runners[0]!) } });
  });
  await page.route((url) => url.pathname === "/api/agents", (route) =>
    answer<ManagedAgentsResponse>(route, withAccounts),
  );
  const teamLimit = (): CredentialLimitDto | undefined =>
    now.teamUntil === undefined ? undefined : {
      runner_id: now.runnerId, runner_name: NAME, runtime: "claude", account: "team", failure: "quota", limit_type: null, reason: "",
      reset_reported: true, since: new Date().toISOString(), until: now.teamUntil,
    };
  await page.route((url) => /^\/api\/agents\/[^/]+$/.test(url.pathname), async (route) => {
    // As the server has it: the limit of the first account set, by its short name, whoever is signed in there.
    if (route.request().method() === "GET") {
      return answer<AgentDetailsResponse>(route, (json) => {
        const limit = (now.chosen[json.agent.handle]?.[0] ?? now.fallback)?.name === "team" ? teamLimit() : undefined;
        return { ...json, agent: { ...json.agent, usage_limit: limit ?? null } };
      });
    }
    const body = route.request().method() === "PATCH" ? (route.request().postDataJSON() as { claude_accounts?: readonly ClaudeAccountRef[] }) : undefined;
    if (body?.claude_accounts === undefined) return route.fallback();
    const handle = new URL(route.request().url()).pathname.split("/")[3]!;
    now.sent.push({ path: handle, body });
    now.chosen[handle] = body.claude_accounts;
    await route.fulfill({ json: withAccounts(await listed<ManagedAgentsResponse>(route, "/api/agents")) });
  });
  await page.route((url) => url.pathname === "/api/runs", (route) =>
    answer<{ runs: readonly RunDto[] }>(route, (json) => ({
      ...json,
      runs: [...json.runs, ...now.runs],
      queued: now.queued,
      limits: [teamLimit()].filter((limit) => limit !== undefined),
    })),
  );
  await page.route((url) => url.pathname.includes("/runtime-usage/"), async (route) => {
    const url = new URL(route.request().url());
    const [, , , runner, , runtime] = url.pathname.split("/");
    const account = url.searchParams.get("account");
    if (runtime === "claude") now.read.push(account);
    await route.fulfill({
      json: {
        runner_id: runner, runtime, read_at: new Date().toISOString(), can_redeem: false, ...(account === null ? {} : { account }),
        usage: { status: "available", rate_limited: false, windows: [{ label: "Current week", used_ratio: account === "team" ? 0.17 : 0.61 }] },
      },
    });
  });
}

describeWeb("several Claude accounts on one computer", () => {
  let wren: TestActor;
  let codex: TestActor;
  /** Of another runtime too, and used with an account of its own for its reviews. */
  let critic: TestActor;

  it.beforeAll(async ({ web: { api, database, workspace } }) => {
    await api("PATCH", `/api/runners/${workspace.runnerId}`, { name: NAME });
    [wren, codex, critic] = await database.db.transaction(async (tx) => {
      const made = [
        await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "claude" }),
        await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "codex" }),
        await createActor(tx, "agent", { defaultRunnerId: workspace.runnerId, runtime: "codex" }),
      ] as const;
      for (const { id } of made) await joinConversation(tx, workspace.channelId, id);
      return made;
    });
  }, 60_000);

  it("shows how to add a Claude account when the computer has only its own sign-in", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      await play(page, world(workspace.runnerId, { accounts: [] }));
      await signIn(page);
      await page.goto(`${server.url}/#/computers`);
      await page.getByRole("button", { name: `Account limits on ${NAME}` }).click();
      const pane = page.locator("[data-side-pane]");
      await pane.getByRole("article", { name: "Claude Code usage" }).getByText("61%").waitFor();
      expect(await pane.getByRole("button", { name: /^(Switch account|All accounts)$/ }).count()).toBe(0);
      await pane.getByText("How to use another Claude account here").click();
      await pane.getByText(addAccountCommand).waitFor();
    } finally {
      await context.close();
    }
  }, 60_000);

  it("shows what each has left, and changes the default only once its owner has read what that does", async ({ web: { api, browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const now = world(workspace.runnerId, { teamUntil: new Date(Date.now() + 3_600_000).toISOString(), accounts: [team, { name: "made", problem: "signed_out" }, own], chosen: { [critic.handle]: [ref(team)] } });
      await play(page, now);
      await signIn(page);
      await page.goto(`${server.url}/#/computers`, { waitUntil: "networkidle" });
      // The list has each account with its agents: those that go by the default, and one with only an agent's reviews.
      const byAccount = page.locator("section#manage-computers").getByRole("list", { name: "Accounts of Claude" });
      await byAccount.getByRole("list", { name: "Agents on Own sign-in" }).getByRole("button", { name: `Details of @${wren.handle}` }).waitFor();
      expect(await byAccount.getByText("By default").count()).toBe(1);
      await byAccount.getByText("Only Claude reviews").waitFor();
      await page.locator("section#manage-computers").getByRole("button", { name: `Account limits on ${NAME}` }).click();
      const pane = page.locator("[data-side-pane]");
      const accounts = pane.getByRole("region", { name: "Claude Code accounts" });
      const ofOwn = accounts.getByRole("article", { name: "Claude Code usage, Own sign-in" });
      const ofTeam = accounts.getByRole("article", { name: "Claude Code usage, team" });
      await ofOwn.getByText("61%").waitFor();
      await ofTeam.getByText("17%").waitFor();
      expect(now.read.toSorted()).toEqual([null, "team"]);
      // The computer's own sign-in is first, and each account says who uses it.
      expect(await accounts.getByRole("article").evaluateAll((all) => all.map((each) => each.getAttribute("aria-label")?.split(", ")[1]))).toEqual(["Own sign-in", "team", "made"]);
      const usersOf = (account: typeof ofOwn) => account.locator("[data-who]").evaluateAll((all) => all.map((each) => each.getAttribute("data-who")));
      expect(await usersOf(ofOwn)).toContain(wren.handle);
      expect(await usersOf(ofTeam)).toEqual([critic.handle]);
      await ofTeam.getByRole("link", { name: new RegExp(`^@${critic.handle}\\s*reviews$`) }).waitFor();
      await ofOwn.getByText("Default", { exact: true }).waitFor();
      expect(await ofTeam.getByText("Default", { exact: true }).count()).toBe(0);
      await ofTeam.getByText(/^Usage limit until .+ Agents with no other account to use wait until then\.$/).waitFor();

      const ofMade = accounts.getByRole("article", { name: "Claude Code usage, made" });
      expect(await ofMade.textContent()).toContain("CLAUDE_CONFIG_DIR=/home/ada/.pier/runtimes/claude/made claude auth login");
      expect(await ofMade.getByRole("button", { name: /default/ }).count()).toBe(0);
      await ofMade.getByText("No agent uses it.").waitFor();
      const another = pane.getByText("How to use another Claude account here");
      await another.click();
      await pane.getByText(addAccountCommand).waitFor();
      await another.click();

      // Pressing the button changes nothing yet, and it can be called off.
      const ask = ofTeam.getByRole("button", { name: `Make team the default on ${NAME}` });
      await ask.click();
      const asked = ofTeam.getByRole("group", { name: `Make team the default on ${NAME}` });
      await expect.poll(() => asked.textContent()).toContain(`@${wren.handle}`);
      const said = (await asked.textContent()) ?? "";
      expect(said).not.toContain(`@${codex.handle}`);
      expect(said).toContain("Claude reviews");
      expect(said).toContain("is sent the conversation so far");
      await asked.getByRole("button", { name: "Cancel" }).click();
      expect(now.sent).toEqual([]);

      // What was asked was about one person's account: somebody else signing in to the folder meanwhile calls it off.
      await ask.click();
      await asked.waitFor();
      now.accounts = [own, { ...team, who: "t2", email: "bob@keel.example" }];
      await api("PATCH", `/api/runners/${workspace.runnerId}`, { task_slots: 3 });
      await ofTeam.getByText(/^bob@keel\.example/).waitFor();
      await expect.poll(() => asked.getByRole("button", { name: "Make default" }).count()).toBe(0);
      expect(now.sent).toEqual([]);
      now.accounts = [own, team];
      await api("PATCH", `/api/runners/${workspace.runnerId}`, { task_slots: 4 });
      await ofTeam.getByText(/^ada@keel\.example/).waitFor();

      await ask.click();
      await asked.getByRole("button", { name: "Make default" }).click();
      await ofTeam.getByText("Default", { exact: true }).waitFor();
      await ofTeam.locator(`[data-who="${wren.handle}"]`).waitFor();
      expect(await ofOwn.getByText("No agent uses it.").count()).toBe(1);
      expect(now.sent).toEqual([{ path: "runner", body: { claude_default_account: { name: "team", who: "t1" } } }]);

      // Back to the computer's own sign-in: no default, as before there were others.
      await ofOwn.getByRole("button", { name: `Make Own sign-in the default on ${NAME}` }).click();
      await ofOwn.getByRole("button", { name: "Make default", exact: true }).click();
      await ofOwn.getByText("Default", { exact: true }).waitFor();
      expect(now.sent.at(-1)).toEqual({ path: "runner", body: { claude_default_account: null } });
    } finally {
      await context.close();
    }
  }, 60_000);

  it("has each account on the computer's card with its agents, and their work under the one it is on", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const now = world(workspace.runnerId, { chosen: { [wren.handle]: [ref(team), ref(spare)] }, runs: [atWork(workspace.runnerId, wren.handle, "spare")] });
      await play(page, now);
      await signIn(page);
      await page.goto(`${server.url}/#/computers`, { waitUntil: "networkidle" });
      const claude = page.locator("section#manage-computers").getByRole("group", { name: "Claude", exact: true });
      const chips = (list: string) => claude.getByRole("list", { name: list, exact: true }).getByRole("button", { name: `Details of @${wren.handle}` }).evaluateAll((all) => all.map((each) => each.getAttribute("aria-label")));
      await claude.getByRole("list", { name: "Agents on spare" }).waitFor();
      expect(await chips("Agents on team")).toEqual([`Details of @${wren.handle}, 1st`]);
      expect(await chips("Agents on spare")).toEqual([`Details of @${wren.handle}, 2nd, 1 at work`]);
      expect(await chips("Agents on Claude")).toEqual([]);

      // It goes on on an account that it is not set to use any more: the work is told, under none of those it is.
      now.runs = [atWork(workspace.runnerId, wren.handle)];
      await page.reload({ waitUntil: "networkidle" });
      await claude.getByRole("list", { name: "Agents on Claude", exact: true }).waitFor();
      expect(await chips("Agents on Claude")).toEqual([`Details of @${wren.handle}, 1 at work`]);
      expect([await chips("Agents on team"), await chips("Agents on spare")]).toEqual([[`Details of @${wren.handle}, 1st`], [`Details of @${wren.handle}, 2nd`]]);

      // Only one account can be read, and it is named all the same.
      now.runs = [];
      now.accounts = [{ name: "computer", problem: "signed_out" }, team];
      now.chosen = { [wren.handle]: [ref(team)] };
      await page.reload({ waitUntil: "networkidle" });
      await claude.getByRole("list", { name: "Agents on team" }).waitFor();
      expect(await chips("Agents on team")).toEqual([`Details of @${wren.handle}`]);
      expect(await claude.getByRole("list", { name: "Accounts of Claude" }).textContent()).toContain("team");

      // The last folder is gone, and the server names no account: the one the agent is set to use stays in both places.
      now.accounts = [];
      await page.reload({ waitUntil: "networkidle" });
      await claude.getByText("Not on this computer").waitFor();
      expect(await chips("Agents on team")).toEqual([`Details of @${wren.handle}`]);
      await page.locator("section#manage-computers").getByRole("button", { name: `Account limits on ${NAME}` }).click();
      const accounts = page.locator("[data-side-pane]").getByRole("region", { name: "Claude Code accounts" });
      const ofTeam = accounts.getByRole("article", { name: "Claude Code usage, team" });
      await ofTeam.getByText('The Claude account "team" is not on this computer. Agents with no other account to use wait.').waitFor();
      expect(await ofTeam.locator("[data-who]").evaluateAll((all) => all.map((each) => each.getAttribute("data-who")))).toEqual([wren.handle]);
      // Nobody is set to use it any more: one runtime like the others again.
      now.chosen = {};
      await page.reload({ waitUntil: "networkidle" });
      await page.locator("[data-side-pane]").getByRole("article", { name: "Claude Code usage", exact: true }).waitFor();
      expect(await accounts.count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 60_000);

  it("lets the default go back when its account's folder is gone, and says who waits meanwhile", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 375, height: 812 }, isMobile: true, hasTouch: true, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const now = world(workspace.runnerId, { accounts: [], fallback: { name: "team", who: "t1" } });
      await play(page, now);
      await signIn(page);
      // An agent that goes by the default has no account to choose from: its page leads to where the default is changed.
      await page.goto(`${server.url}/#/dm/${wren.handle}?details=1`, { waitUntil: "networkidle" });
      await page.getByText("Account unavailable").first().waitFor();
      expect(await page.getByRole("button", { name: "Choose its account below" }).count()).toBe(0);
      await page.getByRole("link", { name: `Change the default of ${NAME}` }).click();
      const pane = page.locator("[data-side-pane]");
      await pane.getByText(/^The Claude account "team" is not on this computer\. It is the default here: agents with no account of their own wait/).waitFor();
      await pane.getByRole("button", { name: `Make Own sign-in the default on ${NAME}` }).click();
      await pane.getByRole("button", { name: "Make default", exact: true }).click();
      await expect.poll(() => pane.getByText(/It is the default here/).count()).toBe(0);
      expect(now.sent).toEqual([{ path: "runner", body: { claude_default_account: null } }]);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("sets the account of an agent, and says when that one cannot be used", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const now = world(workspace.runnerId);
      await play(page, now);
      await signIn(page);
      await page.goto(`${server.url}/#/dm/${wren.handle}?details=1`, { waitUntil: "networkidle" });
      const configuration = page.getByRole("region", { name: "Configuration" });
      const form = page.getByRole("form", { name: `Settings of @${wren.handle}` });
      const edit = configuration.getByRole("button", { name: `Edit @${wren.handle}` });
      const account = form.getByRole("combobox", { name: `Claude account of @${wren.handle}` });
      const save = async (): Promise<void> => {
        await form.getByRole("button", { name: "Save" }).click();
        await form.waitFor({ state: "detached" });
      };
      await configuration.getByText("Computer default (Own sign-in)").waitFor();

      await edit.click();
      await account.click();
      await page.getByRole("option", { name: /^team/ }).click();
      await form.getByText(/its account is sent the conversation so far/).waitFor();
      await save();
      expect(now.sent).toEqual([{ path: wren.handle, body: { claude_accounts: [{ name: "team", who: "t1" }] } }]);
      await configuration.getByText("team", { exact: true }).waitFor();

      // Somebody else signs in there: the choice stays, holds the agent up, and can be made anew. That their account
      // waits for a limit is not what this agent waits for.
      now.accounts = [own, { ...team, who: "t2" }, spare];
      now.teamUntil = new Date(Date.now() + 3_600_000).toISOString();
      await page.reload({ waitUntil: "networkidle" });
      await page.getByText("Account unavailable").first().waitFor();
      expect(await page.locator("[data-side-pane]").textContent()).not.toMatch(/usage limit/i);
      now.teamUntil = undefined;
      await page.getByRole("button", { name: "Choose its account below" }).click();
      await form.waitFor();
      expect(await account.textContent()).toContain("team (cannot be used now)");
      await account.click();
      await page.getByRole("option", { name: "team · ada@keel.example" }).click();
      await save();
      expect(now.sent.at(-1)).toEqual({ path: wren.handle, body: { claude_accounts: [{ name: "team", who: "t2" }] } });
      await expect.poll(() => page.getByText("Account unavailable").count()).toBe(0);

      await edit.click();
      await account.click();
      await page.getByRole("option", { name: "Computer default (Own sign-in)" }).click();
      await save();
      expect(now.sent.at(-1)).toEqual({ path: wren.handle, body: { claude_accounts: [] } });
      await configuration.getByText("Computer default (Own sign-in)").waitFor();

      // One of its accounts is gone and the other waits: it waits for that one, and is not said to have none.
      now.chosen[wren.handle] = [{ name: "gone", who: "g1" }, { name: "team", who: "t2" }];
      now.teamUntil = new Date(Date.now() + 3_600_000).toISOString();
      await page.reload({ waitUntil: "networkidle" });
      const set = configuration.getByRole("listitem");
      await expect.poll(() => set.allTextContents()).toEqual(['1. goneThe Claude account "gone" is not on this computer.', expect.stringMatching(/^2\. teamUsage limit until \S+/)]);
      expect(await page.getByText("Account unavailable").count()).toBe(0);
      const pane = page.locator("[data-side-pane]");
      await pane.getByText("Usage limit", { exact: true }).waitFor();
      await pane.getByText(/^Claude Code on .+, account team, reached a usage limit/).waitFor();

      // The first waits and the second can be used: it is ready.
      now.chosen[wren.handle] = [{ name: "team", who: "t2" }, { name: "spare", who: "s1" }];
      await page.reload({ waitUntil: "networkidle" });
      await expect.poll(() => set.allTextContents()).toEqual([expect.stringMatching(/^1\. teamUsage limit until \S+/), "2. spare"]);
      await pane.getByText("Ready", { exact: true }).waitFor();
      expect(await pane.getByText(/reached a usage limit/).count()).toBe(0);

      // An agent of another runtime has one for the Claude reviews of its Tasks.
      await page.goto(`${server.url}/#/dm/${codex.handle}?details=1`, { waitUntil: "networkidle" });
      await configuration.getByRole("button", { name: `Edit @${codex.handle}` }).click();
      await page.getByRole("combobox", { name: `Claude account for reviews of @${codex.handle}` }).waitFor();
    } finally {
      await context.close();
    }
  }, 60_000);

  it("tells what only the server knows of an account, and which one a Run is on", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      // The server stops at a share of the plan, before Claude Code reports a limit: only its word tells of that. A Run
      // says which account it is on, and one whose usage is still to be read is not told as a trouble.
      const soon = new Date(Date.now() + 3_600_000).toISOString();
      const at = { agent_handle: wren.handle, runner_id: workspace.runnerId, runner_name: NAME, runtime: "claude", account: "team", conversation: null } as const;
      const since = new Date().toISOString();
      await play(page, world(workspace.runnerId, {
        chosen: { [wren.handle]: [{ name: "team", who: "t1", standing: "used_up", until: soon }] },
        runs: [{ ...at, id: "5e000000-0000-4000-8000-0000000000aa", for_task: true, status: "idle", started_at: since, side_question: { available: false, allowed: false, reason: "" } }],
        queued: [{ ...at, for_task: false, since, until: null, held_by: [], reason: "account_unavailable", account_obstacle: "usage_unread" }],
      }));
      await signIn(page);
      await page.goto(`${server.url}/#/dm/${wren.handle}?details=1`, { waitUntil: "networkidle" });
      const pane = page.locator("[data-side-pane]");
      await pane.getByText("Usage limit", { exact: true }).waitFor();
      await pane.getByText(/^The Claude account "team" has almost none of its included usage left, which resets at \S+/).waitFor();
      await pane.getByText(new RegExp(`on ${NAME}, account team, started`)).waitFor();
      await page.goto(`${server.url}/#/runs`, { waitUntil: "networkidle" });
      await page.getByRole("region", { name: "Waiting for a Run" }).getByText("Usage check pending").waitFor();
      expect(await page.getByRole("region", { name: "Blocked" }).count()).toBe(0);
    } finally {
      await context.close();
    }
  }, 45_000);

  it("puts the accounts of an agent in order", async ({ web: { browser, server, signIn, workspace } }) => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, serviceWorkers: "block" });
    try {
      const page = await context.newPage();
      const now = world(workspace.runnerId, { chosen: { [wren.handle]: [{ name: "team", who: "t1" }] } });
      await play(page, now);
      await signIn(page);
      await page.goto(`${server.url}/#/dm/${wren.handle}?details=1`, { waitUntil: "networkidle" });
      await page.getByRole("button", { name: `Edit @${wren.handle}` }).click();
      const field = page.getByRole("group", { name: `Claude account of @${wren.handle}` });
      const shown = async (): Promise<string[]> => (await field.getByRole("combobox").allTextContents()).map((text) => text.split(" · ")[0]!.trim());
      await field.getByRole("button", { name: "Add another account" }).click();
      await field.getByRole("button", { name: "Add another account" }).click();
      expect(await shown()).toEqual(["team", "Own sign-in", "spare"]);
      expect(await field.getByRole("button", { name: "Add another account" }).count()).toBe(0);
      await field.getByRole("button", { name: "Move spare up" }).click();
      await field.getByRole("button", { name: "Remove team" }).click();
      expect(await shown()).toEqual(["spare", "Own sign-in"]);
      await page.getByRole("button", { name: "Save" }).click();
      await field.waitFor({ state: "detached" });
      expect(now.sent).toEqual([{ path: wren.handle, body: { claude_accounts: [{ name: "spare", who: "s1" }, { name: "computer", who: "c1" }] } }]);
    } finally {
      await context.close();
    }
  }, 45_000);
});
