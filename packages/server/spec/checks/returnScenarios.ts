/**
 * The scenarios of WAKING 5.4, an agent that asks to be called again later or calls models; the others are in scenarios.ts,
 * coreScenarios.ts and sessionScenarios.ts. DRIVER.md says what each step means.
 */

import type { Scenario, Step } from "./scenarios.ts";

type Place = Readonly<Record<string, string>>;
type Extra = Readonly<Record<string, unknown>>;

// `$name` stands for the id a step was given with `as`.
const G: Place = { channel: "general" };
const D = (handle: string): Place => ({ direct: handle });
const K = (id: string): Place => ({ task: id });
/** A person by handle, or a turn by `$name`. */
const who = (by: string): Extra => (by.startsWith("$") ? { turn: by } : { by });
const as = (name: string | undefined): Extra => (name === undefined ? {} : { as: name });
/** The step has to be refused. */
const no: Extra = { refused: true };
const crash: Step = { crash: true };
const say = (by: string, to: Place, text: string, name?: string): Step => ({ op: "send", ...who(by), to, text, ...as(name) });
const wakes = (...turns: readonly Step[]): Step => ({ wakes: turns });
/** `extra` says what the turn has to be given. */
const turn = (agent: string, where: Place, hop: number, why: string, messages: readonly string[] = [], name?: string, extra: Extra = {}): Step => ({ agent, in: where, hop, why: [why], messages, ...as(name), ...extra });
const end = (t: string, ok = true): Step => ({ op: "end", turn: t, ok });
const pass = (minutes: number): Step => ({ op: "pass", minutes });
/** The turn asks for a return: once after so many minutes, or with `every` again and again. */
const comeBack = (t: string, minutes: number, text: string, name?: string, extra: Extra = {}): Step => ({ op: "come_back", turn: t, minutes, text, ...extra, ...as(name) });
const every: Extra = { again: true };
const callOff = (by: string, id: string, extra: Extra = {}): Step => ({ op: "call_off", ...who(by), return: id, ...extra });
const give = (by: string, title: string, assignee: string | undefined, name: string, extra: Extra = {}): Step => ({ op: "create_task", ...who(by), title, ...(assignee === undefined ? {} : { assignee }), ...extra, ...as(name) });
const ask = (t: string, task: string, of: string, text: string): Step => ({ op: "ask", turn: t, task, of, text });
const answer = (by: string, task: string, text: string): Step => ({ op: "answer", ...who(by), task, text });
/** The turn has these models look at something. `reports`: one of them ended, with what it says, or without when it failed. */
const callModels = (t: string, models: readonly string[], text: string, name?: string, extra: Extra = {}): Step => ({ op: "call_models", turn: t, models, text, ...extra, ...as(name) });
const reports = (call: string, model: string, text?: string): Step => ({ op: "report", call, model, ...(text === undefined ? {} : { text }) });
const finish = (by: string, task: string): Step => ({ op: "finish", ...who(by), task, text: "Done." });
const s = (name: string, agents: readonly string[], steps: readonly Step[], extra: Pick<Scenario, "models"> = {}): Scenario => ({ name, spec: "WAKING 5.4", agents, channels: { general: agents }, ...extra, steps });

/** ada is called in the channel by alice, and begins the turn `t1`. */
const called: readonly Step[] = [say("alice", G, "@ada start the build", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t1"))];
/** The same by bo, so that ada's turn is at hop 1. */
const calledByBo: readonly Step[] = [
  say("alice", G, "@bo see to the build", "m0"), wakes(turn("bo", G, 0, "mention", ["$m0"], "t0")), say("$t0", G, "@ada start the build", "m1"), end("$t0"), wakes(turn("ada", G, 1, "mention", ["$m1"], "t1")),
];
/** ada is at work on a Task of hers, `k1`, in the turn `t1`. */
const atWork: readonly Step[] = [give("alice", "Fix the importer", "ada", "k1"), wakes(turn("ada", K("$k1"), 0, "task", [], "t1"))];
const MODELS = ["north", "south"] as const;
/** From there she has both models look, in the call `c1`. */
const callsBoth: readonly Step[] = [...atWork, callModels("$t1", MODELS, "Does the importer lose rows?", "c1")];
const [ROWS, FINE] = ["It loses the last row.", "Nothing has to change."] as const;
/** The return for the call. */
const told = (...tells: readonly string[]): Step => wakes(turn("ada", K("$k1"), 1, "return", [], "t2", { tells }));

/** ada comes back again and again, each time asking for the next return, until that is refused. */
const chain = (): Step[] => {
  const steps: Step[] = [];
  for (let hop = 1; hop <= 15; hop += 1) steps.push(comeBack(`$t${hop}`, 5, "Look once more."), end(`$t${hop}`), pass(6), wakes(turn("ada", G, hop, "return", [], `t${hop + 1}`)));
  return steps;
};

export const RETURN_SCENARIOS: Readonly<Record<string, readonly Scenario[]>> = {
  "16-returns": [
    s("an agent comes back once, not before the time, and is told what for", ["ada", "bo"], [
      { op: "watch", agent: "bo", channel: "general", on: true }, say("alice", G, "@ada start the build", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t1"), turn("bo", G, 0, "watched", ["$m1"], "b1")),
      comeBack("$t1", 60, "See whether the build is green, and tell @bo."), end("$t1"), end("$b1"), pass(50), wakes(),
      pass(20), wakes(turn("ada", G, 1, "return", [], "t2", { tells: ["See whether the build is green, and tell @bo."] })), end("$t2"), pass(600), wakes()]),
    s("a return in a Task comes in its workroom, beside a turn elsewhere", ["ada"], [
      ...atWork, comeBack("$t1", 30, "Has the vendor written?"), end("$t1"), say("alice", D("ada"), "Something long.", "m1"), wakes(turn("ada", D("alice"), 0, "direct", ["$m1"], "t2")),
      pass(31), wakes(turn("ada", K("$k1"), 1, "return", [], "t3", { tells: ["Has the vendor written?"] })), end("$t3"), end("$t2"), wakes()]),
    s("a return whose time comes while its agent is at work there waits for the end of the turn", ["ada"], [...called, comeBack("$t1", 10, "Look."), pass(11), wakes(), end("$t1"), wakes(turn("ada", G, 1, "return", [], "t2")), end("$t2"), wakes()]),
    s("a return is not handed into a turn under way, also when its hop is no higher", ["ada", "bo"], [
      ...calledByBo, comeBack("$t1", 10, "Look."), say("alice", G, "Thanks, both.", "m2"), wakes(), pass(11), wakes(), end("$t1"), wakes(turn("ada", G, 1, "return", [], "t2", { tells: ["Look."] })), end("$t2"), wakes()]),
    s("a return whose time comes while the seat is taken comes afterwards, though that turn has replied there", ["ada"], [
      say("alice", D("ada"), "Start the build.", "m1"), wakes(turn("ada", D("alice"), 0, "direct", ["$m1"], "t1")), comeBack("$t1", 10, "Look."), end("$t1"),
      say("alice", G, "@ada something long", "m2"), wakes(turn("ada", G, 0, "mention", ["$m2"], "t2")), pass(11), wakes(), { op: "read", turn: "$t2", in: D("alice") }, say("$t2", D("alice"), "Not yet.", "m3"), end("$t2"),
      wakes(turn("ada", D("alice"), 1, "return", [], "t3", { tells: ["Look."] })), end("$t3"), wakes()]),
    s("a chain of returns ends at hop 15, where the next is refused", ["ada"], [...called, ...chain(), comeBack("$t16", 5, "Look once more.", undefined, no), end("$t16"), pass(600), wakes()]),
    s("a return by a rule comes every time at the same hop, and once for all the times that were missed", ["ada", "bo"], [
      ...calledByBo, comeBack("$t1", 60, "Post the numbers.", undefined, every), end("$t1"),
      pass(61), wakes(turn("ada", G, 2, "return", [], "t2", { tells: ["Post the numbers."] })), end("$t2"), wakes(),
      pass(60), wakes(turn("ada", G, 2, "return", [], "t3")), end("$t3"), pass(300), wakes(turn("ada", G, 2, "return", [], "t4", { tells: ["Post the numbers."] })), end("$t4"), wakes()]),
    s("a return by a rule that comes late does not move the next", ["ada"], [
      ...called, comeBack("$t1", 60, "Post the numbers.", undefined, every), end("$t1"), pass(90), wakes(turn("ada", G, 1, "return", [], "t2")), end("$t2"), pass(25), wakes(), pass(10), wakes(turn("ada", G, 1, "return", [], "t3")), end("$t3"), wakes()]),
    s("a return by a rule is not added to while a turn is at work on one, whether that ends well or fails", ["ada"], [
      ...called, comeBack("$t1", 60, "Post the numbers.", undefined, every), end("$t1"), pass(61), wakes(turn("ada", G, 1, "return", [], "t2")), pass(60), wakes(), end("$t2"), wakes(),
      pass(60), wakes(turn("ada", G, 1, "return", [], "t3")), pass(60), wakes(), end("$t3", false), wakes(turn("ada", G, 1, "return", [], "t4")), end("$t4"), wakes()]),
    s("a return by a rule is not added to while one waits for its turn", ["ada"], [
      ...called, comeBack("$t1", 60, "Post the numbers.", undefined, every), end("$t1"), say("alice", D("ada"), "Something long.", "m2"), wakes(turn("ada", D("alice"), 0, "direct", ["$m2"], "t2")),
      pass(61), wakes(), pass(60), wakes(), pass(60), wakes(), end("$t2"), wakes(turn("ada", G, 1, "return", [], "t3")), end("$t3"), wakes()]),
    s("what a person writes there brings a return to hop 1, and those of a rule for good", ["ada", "bo"], [
      ...calledByBo, comeBack("$t1", 30, "Look."), comeBack("$t1", 60, "Post the numbers.", undefined, every), end("$t1"), say("alice", G, "Thanks, both.", "m2"), wakes(),
      pass(31), wakes(turn("ada", G, 1, "return", [], "t2")), end("$t2"), pass(30), wakes(turn("ada", G, 1, "return", [], "t3")), end("$t3"), pass(60), wakes(turn("ada", G, 1, "return", [], "t4")), end("$t4"), wakes()]),
    s("what an agent writes there leaves the hop of a return as it was", ["ada", "bo"], [
      ...calledByBo, comeBack("$t1", 30, "Look."), end("$t1"), say("alice", D("bo"), "Tell them it is late.", "m2"), wakes(turn("bo", D("alice"), 0, "direct", ["$m2"], "t2")), say("$t2", G, "It is late.", "m3"), end("$t2"), wakes(),
      pass(31), wakes(turn("ada", G, 2, "return", [], "t3")), end("$t3"), wakes()]),
    s("a person's answer in the Task brings a return to hop 1 as well", ["ada", "bo"], [
      say("alice", G, "@bo see to the importer", "m0"), wakes(turn("bo", G, 0, "mention", ["$m0"], "t0")), give("$t0", "Fix the importer", "ada", "k1"), end("$t0"), wakes(turn("ada", K("$k1"), 1, "task", [], "t1")),
      comeBack("$t1", 30, "Look."), ask("$t1", "$k1", "alice", "v1 or v2?"), end("$t1"), answer("alice", "$k1", "v2"), wakes(turn("ada", K("$k1"), 0, "task", [], "t2")), end("$t2"), pass(31), wakes(turn("ada", K("$k1"), 1, "return", [], "t3"))]),
    s("a person who finishes what the Task needed brings a return to hop 1 too", ["ada", "bo"], [
      give("alice", "Choose a format", undefined, "k0"), say("alice", G, "@bo see to the importer", "m0"), wakes(turn("bo", G, 0, "mention", ["$m0"], "t0")), give("$t0", "Fix the importer", "ada", "k1", { needs: ["$k0"] }), say("$t0", K("$k1"), "The format comes tomorrow.", "m1"), end("$t0"),
      wakes(turn("ada", K("$k1"), 1, "workroom", ["$m1"], "t1")), comeBack("$t1", 30, "Look."), end("$t1"), finish("alice", "$k0"), wakes(turn("ada", K("$k1"), 0, "task", [], "t2")), end("$t2"), pass(31), wakes(turn("ada", K("$k1"), 1, "return", [], "t3"))]),
    s("an agent that was asked something in a Task comes back there, though the Task goes to someone else", ["ada", "bo", "cy"], [
      give("alice", "Fix the importer", "bo", "k1"), wakes(turn("bo", K("$k1"), 0, "task", [], "t1")), ask("$t1", "$k1", "ada", "v1 or v2?"), end("$t1"), wakes(turn("ada", K("$k1"), 1, "question", [], "t2")), comeBack("$t2", 30, "Look, then answer."), end("$t2"),
      { op: "assign", by: "alice", task: "$k1", to: "cy" }, wakes(turn("cy", K("$k1"), 0, "task", [], "t3")), end("$t3"), pass(31), wakes(turn("ada", K("$k1"), 1, "return", [], "t4", { tells: ["Look, then answer."] })), end("$t4"), wakes()]),
    s("a return comes though the Task waits for an answer", ["ada"], [
      ...atWork, comeBack("$t1", 30, "Has the vendor written?"), ask("$t1", "$k1", "alice", "v1 or v2?"), end("$t1"), wakes(), pass(31), wakes(turn("ada", K("$k1"), 1, "return", [], "t2")), { op: "task", by: "alice", task: "$k1", stands: { state: "waiting" } }]),
    s("a return comes though another Task holds this one up", ["ada"], [
      give("alice", "Choose a format", undefined, "k0"), give("alice", "Fix the importer", "ada", "k1", { needs: ["$k0"] }), wakes(), say("alice", K("$k1"), "The format comes tomorrow.", "m1"), wakes(turn("ada", K("$k1"), 0, "workroom", ["$m1"], "t1")),
      comeBack("$t1", 30, "Is the format there?"), end("$t1"), pass(31), wakes(turn("ada", K("$k1"), 1, "return", [], "t2"))]),
    s("the end of a Task calls its returns off, and reopening it brings none back", ["ada"], [
      ...atWork, comeBack("$t1", 30, "Look."), comeBack("$t1", 60, "Look again.", undefined, every), finish("$t1", "$k1"), end("$t1"), { op: "reopen", by: "alice", task: "$k1", text: "One more thing." }, wakes(turn("ada", K("$k1"), 0, "task", [], "t2")), pass(61), wakes(), finish("$t2", "$k1"), end("$t2"), pass(61), wakes()]),
    s("in a Task that has ended no return can be asked for", ["ada"], [
      ...atWork, finish("$t1", "$k1"), comeBack("$t1", 30, "Look.", undefined, no), end("$t1"), say("alice", K("$k1"), "How did it go?", "m1"), wakes(turn("ada", K("$k1"), 0, "workroom", ["$m1"], "t2")), comeBack("$t2", 30, "Look.", undefined, no), end("$t2"), pass(31), wakes()]),
    s("a return is called off by its agent or by a person, and by no other agent", ["ada", "bo"], [
      say("alice", G, "@ada @bo start the build", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t1"), turn("bo", G, 0, "mention", ["$m1"], "b1")),
      comeBack("$t1", 30, "Look at the first.", "r1"), comeBack("$t1", 30, "Look at the second.", "r2"), comeBack("$t1", 60, "Post the numbers.", "r3", every), comeBack("$t1", 30, "Look at the last.", "r4"),
      callOff("$t1", "$r1"), callOff("alice", "$r2"), callOff("alice", "$r3"), callOff("$b1", "$r4", no), end("$t1"), end("$b1"),
      pass(31), wakes(turn("ada", G, 1, "return", [], "t2", { tells: ["Look at the last."] })), end("$t2"), pass(120), wakes()]),
    s("what a turn asked for stands when that turn is stopped, and a turn that fails gives its return back", ["ada"], [
      ...called, comeBack("$t1", 30, "Look."), { op: "stop", by: "alice", which: "$t1" }, wakes(), pass(31), wakes(turn("ada", G, 1, "return", [], "t2")), end("$t2", false), wakes(turn("ada", G, 1, "return", [], "t3", { tells: ["Look."] })), end("$t3"), wakes()]),
    s("a return outlives the system: it comes after a restart, and once", ["ada"], [
      ...called, comeBack("$t1", 30, "Look."), end("$t1"), crash, pass(20), wakes(), pass(11), crash, wakes(turn("ada", G, 1, "return", [], "t2", { tells: ["Look."] })), crash, wakes(), end("$t2"), pass(60), wakes()]),
  ],
  "20-called-models": [
    s("models called together bring one return, once the last has reported, with what each said", ["ada"], [
      ...callsBoth, end("$t1"), wakes(), reports("$c1", "south", ROWS), wakes(), reports("$c1", "north", FINE), told(ROWS, FINE), end("$t2"), wakes()], { models: MODELS }),
    s("a model that failed is named in the return with what the other said", ["ada"], [...callsBoth, end("$t1"), reports("$c1", "north", ROWS), reports("$c1", "south"), told(ROWS, "south"), end("$t2"), wakes()], { models: MODELS }),
    s("models that all failed bring a return as well", ["ada"], [...callsBoth, end("$t1"), reports("$c1", "north"), reports("$c1", "south"), told(...MODELS), end("$t2"), wakes()], { models: MODELS }),
    s("a model that does not report holds the return up until the time is over, and calls on nobody afterwards", ["ada"], [
      ...callsBoth, end("$t1"), reports("$c1", "north", ROWS), pass(5), wakes(), pass(1_440), told(ROWS, "south"), end("$t2"), reports("$c1", "south", FINE), wakes()], { models: MODELS }),
    s("what models report while their agent is at work there waits for the end of the turn", ["ada"], [...callsBoth, reports("$c1", "north", ROWS), reports("$c1", "south", FINE), wakes(), end("$t1"), told(ROWS, FINE), end("$t2"), wakes()], { models: MODELS }),
    s("models that are called off bring no return, whatever they report", ["ada"], [
      say("alice", G, "The importer is ready.", "m1"), say("alice", { thread: "$m1" }, "@ada does it lose rows?", "m2"), wakes(turn("ada", { thread: "$m1" }, 0, "mention", ["$m2"], "t1")),
      callModels("$t1", MODELS, "Does the importer lose rows?", "c1"), reports("$c1", "north", ROWS), callOff("$t1", "$c1"), end("$t1"), reports("$c1", "south", FINE), wakes(), pass(1_440), wakes()], { models: MODELS }),
    s("the end of a Task calls off the models called in it, and reopening it brings none back", ["ada"], [
      ...callsBoth, finish("$t1", "$k1"), end("$t1"), reports("$c1", "north", ROWS), { op: "reopen", by: "alice", task: "$k1", text: "One more thing." }, wakes(turn("ada", K("$k1"), 0, "task", [], "t2")), reports("$c1", "south", FINE), finish("$t2", "$k1"), end("$t2"), wakes(), pass(1_440), wakes()], { models: MODELS }),
    s("in a Task that has ended no models can be called", ["ada"], [...atWork, finish("$t1", "$k1"), callModels("$t1", ["north"], "Was it right?", undefined, no), end("$t1"), wakes()], { models: MODELS }),
    s("a call of models outlives the system, and brings its return once", ["ada"], [...callsBoth, end("$t1"), reports("$c1", "north", ROWS), crash, wakes(), reports("$c1", "south", FINE), crash, told(ROWS, FINE), crash, wakes(), end("$t2"), wakes()], { models: MODELS }),
  ],
};
