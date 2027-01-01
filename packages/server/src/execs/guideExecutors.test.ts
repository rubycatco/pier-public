/** The names a channel's guide gives to executors (T-2660): what is read of it, and what an executor called by one is told. */

import { eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { EXEC_LIMITS, PANEL_LIMITS, type RuntimeCatalogDto } from "@pier/shared/protocol";

import type { Database } from "../db/client.ts";
import { panels, runners } from "../db/schema.ts";
import { createPgliteDatabase, emptyDatabase } from "../db/testing.ts";
import { CLAUDE, CODEX, execWorld, GROK, offers, type ExecWorld } from "./execsTesting.ts";
import { executorsIn } from "./guideExecutors.ts";

const block = (...lines: string[]): string => ["```executors", ...lines, "```"].join("\n");

describe("the names in a guide", () => {
  it("are read from its blocks for executors, and from nowhere else", () => {
    const guide = ["# How we work", "reviewer: grok-4.7", "```sh\npainter: grok-4.7\n```", `- in a list:\n\n  ${block("nested: grok-4.7").replaceAll("\n", "\n  ")}`, `> ${block("quoted: grok-4.7").replaceAll("\n", "\n> ")}`, block(`reviewer: ${CODEX} --with D-12 D-9 D-12`, "", `  second-look:${CLAUDE}  `), block(`reader: ${GROK}`)].join("\n\n");
    expect(executorsIn(guide, "D-2")).toEqual({
      executors: [{ name: "reviewer", model: CODEX, with: ["D-12", "D-9"] }, { name: "second-look", model: CLAUDE, with: [] }, { name: "reader", model: GROK, with: [] }],
      problems: [],
    });
    expect(executorsIn("No block.", "D-2")).toEqual({ executors: [], problems: [] });
  });

  it.each([
    [`reviewer: ${CODEX} D-12`, "cannot be read"],
    [`reviewer: ${CODEX} ${CLAUDE}`, "cannot be read"],
    [`reviewer: ${CODEX} --with`, "cannot be read"],
    // Said by someone, and no Doc.
    [`reviewer: ${CODEX} --with T-9:5`, "cannot be read"],
    [`reviewer: ${CODEX} --with D-12:5`, "cannot be read"],
    [`reviewer: ${CODEX} --with #general:12`, "cannot be read"],
    [`reviewer: ${CODEX} --with D-12 --repo webapp`, "cannot be read"],
    ["reviewer:", "cannot be read"],
    [`reviewer: ${CODEX} --with D-2`, "names the guide itself"],
    [`reviewer: ${CLAUDE}\nreviewer: ${CODEX}`, "more than one line for reviewer"],
  ])("are none of a line such as %j", (line, why) => {
    const { executors, problems } = executorsIn(block(line, `reader: ${GROK}`), "D-2");
    expect(executors.map(({ name }) => name)).toEqual(["reader"]);
    expect(problems).toEqual([{ name: "reviewer", text: expect.stringContaining(why) }]);
  });

  it("are none of a line that begins with no name", () => {
    expect(executorsIn(block("Reviewer: grok-4.7"), "D-2").problems).toEqual([{ name: undefined, text: expect.stringContaining('"Reviewer: grok-4.7" cannot be read. A line is a name') }]);
  });
});

describe("an executor called by its name", () => {
  let database: Database;
  let world: ExecWorld;
  beforeAll(async () => {
    database = await createPgliteDatabase();
  });
  afterAll(() => database.close());
  beforeEach(async () => {
    await emptyDatabase(database.db);
    world = await execWorld(database.db);
  });
  afterEach(() => world.close());

  const doc = async (title: string, content: string): Promise<string> => (await world.api.createDoc(world.workspace.owner, { title, content, home: world.channel })).body.doc.ref;
  /** A Doc that says how reviews are done, and a guide that says who does them. */
  async function guided(line = (review: string) => `reviewer: ${CODEX} --with ${review}`, before = "") {
    const review = await doc("How we review", "Reproduce what you find. See T-1.");
    const guide = await doc("How we work", `${before}\n\n${block(line(review))}`);
    await world.api.setGuide(world.workspace.owner, world.channel, guide);
    return { review, guide };
  }
  const rewrite = async (ref: string, content: string): Promise<void> => {
    const { doc: now } = (await world.api.doc(world.workspace.owner, ref)).body;
    expect((await world.api.submitDoc(world.workspace.owner, ref, { content, base_version: now.version })).status).toBe(200);
  };
  const refused = async (call: ReturnType<ExecWorld["call"]>): Promise<string> => {
    const { status, error } = await call;
    expect(status).toBe(400);
    expect(world.sent).toEqual([]);
    expect(error?.message).toMatch(/^Nobody was called\. /);
    return error?.message ?? "";
  };
  const files = (name: string) => Object.fromEntries(world.of(name).files.map((file) => [file.name, file.text]));

  it("is the model the guide says, works by the Doc on its line, and is told of by both names", async () => {
    const { review, guide } = await guided();
    const { ref, caller, room } = await world.atWork();
    const { status, body } = await world.call(caller, { names: ["reviewer"] });
    expect(status).toBe(202);
    const named = { guide: { doc: guide, version: 1 }, executors: [{ name: "reviewer", model: CODEX, with: [review] }] };
    expect(body.exec).toMatchObject({ names: [CODEX], named });

    const { prompt, model, effort } = world.of(CODEX);
    expect([model, effort]).toEqual(["gpt-6.3-astra", "xhigh"]);
    expect(prompt).toContain(`called once by an agent in Pier as \`reviewer\`, from ${ref},`);
    const way = `materials/01-${review}.md`;
    expect(prompt).toContain(`The <ask> above says what is wanted of you, and ${way} how \`reviewer\` works here: read that first, and go by it.`);
    expect(prompt).toContain(`comes first, then the <ask>, then ${way}.`);
    expect(files(CODEX)).toMatchObject({ [`01-${review}.md`]: "Reproduce what you find. See T-1.", [`02-${guide}.md`]: expect.stringContaining("reviewer:") });

    const [line] = await world.said(room);
    expect(line?.content).toMatch(new RegExp(`^calls reviewer \\(${CODEX}\\) to look at `));
    const live = (await world.api.runs(world.workspace.owner)).body.panels;
    expect(live).toEqual([expect.objectContaining({ name: CODEX, called_as: "reviewer" })]);
    await world.answer(world.of(CODEX));
    const card = (await world.said(room)).at(-1);
    expect(card?.content).toContain(`TL;DR: reviewer (${CODEX}) reported.`);
    expect(card?.content).toContain(`## reviewer (${CODEX}): reported`);
    const shown = (await world.api.read(world.workspace.owner, ref)).body.messages.at(-1)?.panel;
    expect(shown?.models).toEqual([expect.objectContaining({ name: CODEX, called_as: "reviewer" })]);
    expect((await world.api.panel(world.workspace.owner, body.exec.id)).body.panel.models).toEqual([expect.objectContaining({ called_as: "reviewer" })]);
  });

  it("alone works by its Doc: to the others of the call it is what they are given, or nothing", async () => {
    const { review } = await guided();
    const { caller } = await world.atWork();
    const picture = await world.picture(world.workspace.channelId, "how.png");
    await rewrite(review, `Reproduce what you find. ${picture.link}`);
    await world.call(caller, { names: ["reviewer", CLAUDE] });
    expect(Object.values(files(CLAUDE)).join()).not.toContain("Reproduce");
    expect(world.of(CLAUDE).pictures).toEqual([]);
    expect(world.of(CODEX).pictures).toHaveLength(1);
    expect(world.of(CLAUDE).prompt).toContain("Only the <ask> above says what is wanted of you.");
    expect(world.of(CLAUDE).prompt).not.toContain("reviewer");

    // Named for all, or in the ask, it is material to the other, and still the way of this one, once.
    for (const more of [{ with: [review] }, { ask: `Does it keep to ${review}?` }]) {
      // oxlint-disable-next-line no-await-in-loop -- one call after the other: a computer runs three at once.
      for (const name of [CODEX, CLAUDE]) await world.answer(world.of(name));
      // oxlint-disable-next-line no-await-in-loop
      expect((await world.call(caller, { names: ["reviewer", CLAUDE], ...more })).status).toBe(202);
      expect(Object.values(files(CLAUDE)).filter((text) => text.includes("Reproduce"))).toHaveLength(1);
      expect(Object.values(files(CODEX)).filter((text) => text.includes("Reproduce"))).toHaveLength(1);
      expect(world.of(CODEX).prompt).toContain(`materials/01-${review}.md how \`reviewer\` works here`);
      expect(world.of(CLAUDE).prompt).toContain("Only the <ask> above");
    }
  });

  it("has its Doc counted once towards what --with may hold, also when that is named for the others", async () => {
    const { review } = await guided();
    const { caller } = await world.atWork();
    await rewrite(review, "x".repeat(EXEC_LIMITS.withLength / 2 + 1));
    expect((await world.call(caller, { names: ["reviewer", CLAUDE], with: [review] })).status).toBe(202);
  });

  it("does not have its Doc a second time as material when the agent names that out of habit", async () => {
    const { review } = await guided();
    const { caller } = await world.atWork();
    expect((await world.call(caller, { names: ["reviewer"], with: [review], ask: `By ${review}.` })).status).toBe(202);
    expect(Object.keys(files(CODEX)).filter((name) => name.includes(review))).toEqual([`01-${review}.md`]);
  });

  it("is read from all of a long guide, however little of that the executor is given", async () => {
    const { guide } = await guided(undefined, "A long rule. ".repeat(PANEL_LIMITS.guideLength / 10));
    const { caller } = await world.atWork();
    expect((await world.call(caller, { names: ["reviewer"] })).status).toBe(202);
    expect(files(CODEX)[`02-${guide}.md`]?.length).toBe(PANEL_LIMITS.guideLength);
  });

  it("stays whom it stood for when the call was made, also when that is asked for again", async () => {
    const { review, guide } = await guided();
    const { caller } = await world.atWork();
    // The guide gives the name to another while the computer looks for the code.
    world.at.code = async () => {
      await rewrite(guide, block(`reviewer: ${CLAUDE}`));
      return {};
    };
    const first = await world.call(caller, { names: ["reviewer"], idempotency_key: "k1" });
    expect(first.body.exec).toMatchObject({ names: [CODEX], named: { guide: { doc: guide, version: 1 }, executors: [{ model: CODEX, with: [review] }] } });
    const [panel] = await database.db.select({ subject: panels.subject }).from(panels).where(eq(panels.id, first.body.exec.id));
    expect(panel?.subject).toMatchObject({ guide: { doc: guide, version: 2 }, named: { guide: { doc: guide, version: 1 } } });

    await rewrite(guide, "Nobody is named here now.");
    const again = await world.call(caller, { names: ["reviewer"], idempotency_key: "k1" });
    expect([again.status, again.body.replayed, again.body.exec.id]).toEqual([200, true, first.body.exec.id]);
  });

  it("is refused when it is the same model as another of the call, or its name is a model's", async () => {
    await guided((review) => `reviewer: ${CODEX} --with ${review}\nreader: ${CODEX}\nclaude-haiku-5-5: ${CLAUDE}`);
    const { caller } = await world.atWork();
    expect(await refused(world.call(caller, { names: ["reviewer", CODEX] }))).toContain(`reviewer and ${CODEX} are the same model, ${CODEX}. Name each model once.`);
    expect(await refused(world.call(caller, { names: ["reader", "reviewer"] }))).toContain(`reader and reviewer are the same model, ${CODEX}.`);

    const offered = offers([world.channel]);
    const claude = { ...offered.claude!, models: [{ id: "claude-haiku-5-5", default: true }] } as RuntimeCatalogDto;
    await database.db.update(runners).set({ runtimeModels: { ...offered, claude } });
    expect(await refused(world.call(caller, { names: ["claude-haiku-5-5"] }))).toContain("claude-haiku-5-5 is the full name of a model, and D-");
  });

  it("is refused with what to change, when the guide does not say who it is", async () => {
    const { review, guide } = await guided((ref) => `reviewer: ${CODEX} ${ref}\nold: codex-gpt-5-high\nlost: ${CODEX} --with D-999\nreader: ${GROK} --with ${ref}`);
    const { caller } = await world.atWork();
    expect(await refused(world.call(caller, { names: ["reviewer"] }))).toContain(`${guide}, the channel's guide, does not say who reviewer is. "reviewer: ${CODEX} ${review}" cannot be read.`);
    expect(await refused(world.call(caller, { names: ["old"] }))).toContain(`${guide}, the channel's guide, says that old is codex-gpt-5-high, and there is no model called that: change its line there.`);
    expect(await refused(world.call(caller, { names: ["lost"] }))).toContain(`${guide} says that lost works by D-999, and there is none, or you cannot see it.`);
    expect(await refused(world.call(caller, { names: ["painter"] }))).toContain(`There is no model called painter. A model is named in full, with its effort where it has one. ${guide}, the channel's guide, names old, lost, reader. "reviewer:`);

    const loans = await world.otherProject();
    const theirs = await world.session(loans.room);
    expect(await refused(world.call(theirs, { names: ["reader"] }))).toContain("The channel's guide names no executors (pier manual exec).");
  });

  it("is not called when its model may not have the Doc it works by", async () => {
    const loans = await world.otherProject();
    const theirs = (await world.api.createDoc(world.workspace.owner, { title: "Their reviews", content: "Heron.", home: loans.channel })).body.doc.ref;
    await guided(() => `reader: ${GROK} --with ${theirs}\nreviewer: ${CODEX} --with ${theirs}`);
    const { caller } = await world.atWork();
    expect(await refused(world.call(caller, { names: ["reader"] }))).toContain(`${theirs} cannot be given to ${GROK}: grok may not read what is in ${loans.channel}`);
    expect((await world.call(caller, { names: ["reviewer", GROK] })).status).toBe(202);
    expect(Object.values(files(GROK)).join()).not.toContain("Heron.");
  });

  it("is listed first where the guide names it, with where its model can run and the lines that are not read", async () => {
    const { review, guide } = await guided((ref) => `reviewer: ${CODEX} --with ${ref}\nold: codex-gpt-5-high\nbroken`);
    const { caller } = await world.atWork();
    const { body } = await world.api.execNames(caller);
    const computer = `laptop-${world.workspace.owner.handle}`;
    expect(body.guide).toEqual({
      doc: guide,
      executors: [{ name: "reviewer", model: CODEX, with: [review], computers: [computer] }, { name: "old", model: "codex-gpt-5-high", with: [], computers: [] }],
      problems: [expect.stringContaining('"broken" cannot be read.')],
    });
    expect(body.names.map(({ name }) => name)).toEqual([CLAUDE, "claude-opus-5.6-max", CODEX, GROK]);
    const loans = await world.otherProject();
    expect((await world.api.execNames(await world.session(loans.room))).body.guide).toBeUndefined();
  });
});
