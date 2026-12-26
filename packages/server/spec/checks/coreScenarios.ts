/**
 * The scenarios of CONVERSATIONS.md and TASKS.md; those of WAKING.md are in scenarios.ts, which puts both together.
 * DRIVER.md says what each step means.
 */

import type { Scenario, Step } from "./scenarios.ts";

type Place = Readonly<Record<string, string>>;
type Extra = Readonly<Record<string, unknown>>;

// `$name` stands for the id a step was given with `as`.
const G: Place = { channel: "general" };
const D = (handle: string): Place => ({ direct: handle });
const T = (id: string): Place => ({ thread: id });
const K = (id: string): Place => ({ task: id });
/** A person by handle, or a turn by `$name`. */
const who = (by: string): Extra => (by.startsWith("$") ? { turn: by } : { by });
const as = (name: string | undefined): Extra => (name === undefined ? {} : { as: name });
/** The step has to be refused. */
const no: Extra = { refused: true };
const crash: Step = { crash: true };
const drain: Step = { drain: true };
const say = (by: string, to: Place, text: string, name?: string, extra: Extra = {}): Step => ({ op: "send", ...who(by), to, text, ...as(name), ...extra });
/** As agents send by default: held back when there is something the turn has not seen. */
const speak = (by: string, to: Place, text: string, name?: string, extra: Extra = {}): Step => say(by, to, text, name, { check: true, ...extra });
const read = (by: string, where: Place, extra: Extra = {}): Step => ({ op: "read", ...who(by), in: where, ...extra });
const news = (by: string, where: Place, extra: Extra): Step => ({ op: "new", by, in: where, ...extra });
const wakes = (...turns: readonly Step[]): Step => ({ wakes: turns });
const turn = (agent: string, where: Place, hop: number, why: string | readonly string[], messages: readonly string[] = [], name?: string): Step => ({ agent, in: where, hop, why: [why].flat(), messages, ...as(name) });
const end = (t: string): Step => ({ op: "end", turn: t, ok: true });
const give = (by: string, title: string, assignee: string | undefined, name: string | undefined, extra: Extra = {}): Step => ({ op: "create_task", ...who(by), title, ...(assignee === undefined ? {} : { assignee }), ...extra, ...as(name) });
const assign = (by: string, task: string, to: string, extra: Extra = {}): Step => ({ op: "assign", ...who(by), task, to, ...extra });
const ask = (by: string, task: string, of: string, text: string, name?: string, extra: Extra = {}): Step => ({ op: "ask", ...who(by), task, of, text, ...as(name), ...extra });
const request = (by: string, task: string, text: string, name?: string, extra: Extra = {}): Step => ({ op: "request", ...who(by), task, text, ...as(name), ...extra });
const answer = (by: string, task: string, question: string | undefined, text: string, extra: Extra = {}): Step => ({ op: "answer", ...who(by), task, ...(question === undefined ? {} : { question }), text, ...extra });
const decide = (by: string, task: string, id: string, approve: boolean, text?: string, extra: Extra = {}): Step => ({ op: "decide", ...who(by), task, request: id, approve, ...(text === undefined ? {} : { text }), ...extra });
const withdraw = (by: string, task: string, extra: Extra = {}): Step => ({ op: "withdraw", ...who(by), task, ...extra });
const finish = (by: string, task: string, text = "Done.", extra: Extra = {}): Step => ({ op: "finish", ...who(by), task, text, ...extra });
const cancel = (by: string, task: string, text = "No longer wanted.", extra: Extra = {}): Step => ({ op: "cancel", ...who(by), task, text, ...extra });
const reopen = (by: string, task: string, text: string, extra: Extra = {}): Step => ({ op: "reopen", ...who(by), task, text, ...extra });
const drop = (by: string, task: string, need: string, extra: Extra = {}): Step => ({ op: "drop_need", ...who(by), task, need, ...extra });
/** How the Task stands, as far as it is said here. */
const stands = (task: string, how: Extra): Step => ({ op: "task", by: "alice", task, stands: how });
const waitingFor = (by: string, tasks: readonly string[]): Step => ({ op: "waiting_for", by, tasks });
const msg = (by: string, text: string, id?: string): Extra => ({ kind: "message", by, text, ...(id === undefined ? {} : { id }) });
const report = (task: string, state: string, text: string): Extra => ({ kind: "report", task, state, text });
const event = (by: string, text: string): Extra => ({ kind: "event", by, text });
const s = (name: string, spec: string, agents: readonly string[], steps: readonly Step[], people?: readonly string[]): Scenario => ({
  name, spec, ...(people === undefined ? {} : { people }), agents, channels: { general: agents }, steps,
});

/** ada is at work in her direct conversation with alice. */
const busy = (name = "t1"): Step[] => [say("alice", D("ada"), "Something long.", "m0"), wakes(turn("ada", D("alice"), 0, "direct", ["$m0"], name))];
/** ada is at work on a Task of hers. */
const atWork = (task = "k1", name = "t1", title = "Fix the importer"): Step[] => [give("alice", title, "ada", task), wakes(turn("ada", K(`$${task}`), 0, "task", [], name))];

export const CORE_SCENARIOS: Readonly<Record<string, readonly Scenario[]>> = {
"7-seen": [
  s("everyone reads a conversation in the same order", "CONVERSATIONS 2", ["ada"], [
    say("alice", D("ada"), "One.", "m1"), wakes(turn("ada", D("alice"), 0, "direct", ["$m1"], "t1")), say("$t1", D("alice"), "Two.", "m2"), say("alice", D("ada"), "Three.", "m3"),
    read("alice", D("ada"), { shows: [msg("alice", "One.", "$m1"), msg("ada", "Two.", "$m2"), msg("alice", "Three.", "$m3")] }),
    read("$t1", D("alice"), { shows: [msg("alice", "One.", "$m1"), msg("ada", "Two.", "$m2"), msg("alice", "Three.", "$m3")] })]),
  s("a reply in a thread is in the thread and not in the channel", "CONVERSATIONS 1", ["ada"], [
    say("alice", G, "The plan for May", "m1"), read("alice", T("$m1"), { shows: [] }), say("alice", T("$m1"), "It needs a date.", "m2"),
    read("alice", G, { shows: [msg("alice", "The plan for May", "$m1")] }), read("alice", T("$m1"), { shows: [msg("alice", "It needs a date.", "$m2")] })]),
  s("an agent's message is held back when it has not seen the latest, and goes out once it has been shown it", "CONVERSATIONS 5", ["ada"], [
    say("alice", G, "@ada shall we ship today?", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t1")), say("alice", G, "Wait, the build is red.", "m2"),
    speak("$t1", G, "Yes, shipping now.", undefined, { held: ["$m2"] }), read("alice", G, { shows: [msg("alice", "@ada shall we ship today?"), msg("alice", "Wait, the build is red.")] }),
    speak("$t1", G, "Then not today.", "m3"), read("alice", G, { shows: [msg("alice", "@ada shall"), msg("alice", "Wait"), msg("ada", "Then not today.", "$m3")] })]),
  s("what is said after an agent was held back holds it back again", "CONVERSATIONS 5", ["ada"], [
    ...busy(), say("alice", G, "One.", "m1"), speak("$t1", G, "Hello.", undefined, { held: ["$m1"] }), say("alice", G, "Two.", "m2"), speak("$t1", G, "Hello.", undefined, { held: ["$m2"] }), speak("$t1", G, "Hello.", "m3")]),
  s("reading counts as seeing", "CONVERSATIONS 4", ["ada"], [...busy(), say("alice", G, "One."), say("alice", G, "Two."), read("$t1", G), speak("$t1", G, "Both read.", "m3")]),
  s("having seen the last message is not having seen those before it", "CONVERSATIONS 4", ["ada"], [
    ...busy(), say("alice", G, "One.", "m1"), say("alice", G, "Two.", "m2"), say("alice", G, "Three.", "m3"), read("$t1", G, { newest: 1, shows: [msg("alice", "Three.", "$m3")] }), speak("$t1", G, "Hello.", undefined, { held: ["$m1", "$m2"] })]),
  s("its own messages do not hold an agent back", "CONVERSATIONS 5", ["ada"], [...busy(), speak("$t1", G, "One.", "m1"), speak("$t1", G, "Two.", "m2"), speak("$t1", T("$m1"), "And this.", "m3"), speak("$t1", T("$m1"), "And that.", "m4")]),
  s("what one turn has seen is not what another agent's turn has seen", "CONVERSATIONS 4", ["ada", "bo"], [
    ...busy(), say("alice", D("bo"), "Something else.", "m5"), wakes(turn("bo", D("alice"), 0, "direct", ["$m5"], "t2")), say("alice", G, "One.", "m1"), read("$t1", G), speak("$t2", G, "Hello.", undefined, { held: ["$m1"] })]),
  s("in a thread only the thread counts, and in the channel only the channel", "CONVERSATIONS 5", ["ada"], [
    say("alice", G, "Topic", "m1"), ...busy(), read("$t1", G), say("alice", G, "Another topic", "m2"), speak("$t1", T("$m1"), "On the first one.", "m3"), say("alice", T("$m1"), "Go on.", "m4"), wakes(),
    speak("$t1", T("$m1"), "I will.", undefined, { held: ["$m4"] }), speak("$t1", G, "And here.", undefined, { held: ["$m2"] })]),
  s("people are never held back", "CONVERSATIONS 5", ["ada"], [...busy(), say("$t1", G, "One."), say("bob", G, "Two.", "m2", { check: true }), say("alice", G, "Three.", "m3", { check: true })], ["alice", "bob"]),
  s("a message held back calls on nobody", "CONVERSATIONS 5", ["ada", "bo"], [
    ...busy(), say("alice", G, "One.", "m1"), speak("$t1", G, "@bo please check", undefined, { held: ["$m1"] }), wakes(), speak("$t1", G, "@bo please check", "m2"), wakes(turn("bo", G, 1, "mention", ["$m2"]))]),
  s("a message held back is no reply: what waited there still wakes the agent", "CONVERSATIONS 5", ["ada"], [
    say("alice", G, "Topic", "m1"), ...busy(), say("alice", T("$m1"), "@ada is it green?", "m2"), read("$t1", T("$m1")), say("alice", T("$m1"), "The nightly one, @ada.", "m3"),
    speak("$t1", T("$m1"), "It is.", undefined, { held: ["$m3"] }), end("$t1"), wakes(turn("ada", T("$m1"), 0, "mention", ["$m2", "$m3"]))]),
  s("a message that goes out as it stands deals only with what the turn had seen", "CONVERSATIONS 5", ["ada"], [
    say("alice", G, "Topic", "m1"), ...busy(), say("alice", T("$m1"), "@ada is it green?", "m2"), read("$t1", T("$m1")), say("alice", T("$m1"), "The nightly one, @ada.", "m3"),
    say("$t1", T("$m1"), "It is.", "m4"), end("$t1"), wakes(turn("ada", T("$m1"), 0, "mention", ["$m3"]))]),
  s("what a turn has seen survives the server's death", "CONVERSATIONS 4", ["ada"], [
    ...busy(), say("alice", G, "One.", "m1"), read("$t1", G), say("alice", G, "Two.", "m2"), crash, speak("$t1", G, "Hello.", undefined, { held: ["$m2"] }), crash, speak("$t1", G, "Hello.", "m3")]),
  s("being shown what it missed counts as seeing, also after the server's death", "CONVERSATIONS 5", ["ada"], [
    ...busy(), say("alice", G, "One.", "m1"), speak("$t1", G, "Hello.", undefined, { held: ["$m1"] }), crash, speak("$t1", G, "Hello.", "m2"), read("alice", G, { shows: [msg("alice", "One.", "$m1"), msg("ada", "Hello.", "$m2")] })]),
  s("what a turn in another seat has seen is not dealt with by a reply from this one", "WAKING 7", ["ada"], [
    ...busy(), give("alice", "Fix the importer", "ada", "k1"), wakes(turn("ada", K("$k1"), 0, "task", [], "t2")), say("alice", G, "@ada is it green?", "m1"), read("$t2", G), say("$t1", T("$m1"), "Busy just now."), end("$t1"), wakes(turn("ada", G, 0, "mention", ["$m1"]))]),
  s("a text that comes with a change to a Task is not held back", "CONVERSATIONS 5", ["ada"], [
    ...atWork(), finish("$t1", "$k1"), say("alice", K("$k1"), "Hm, wait.", "m1"), reopen("$t1", "$k1", "Not finished after all."), stands("$k1", { state: "open", assignee: "ada" }), speak("$t1", K("$k1"), "I go on.", undefined, { held: ["$m1"] })]),
  s("what a person has read is not new to them, whatever others have read", "CONVERSATIONS 6", ["ada"], [
    say("alice", G, "One.", "m1"), say("alice", G, "Two.", "m2"), news("bob", G, { has: ["$m1", "$m2"] }), read("bob", G), news("bob", G, { ids: [] }), news("carl", G, { has: ["$m1", "$m2"] }),
    say("alice", G, "Three.", "m3"), news("bob", G, { ids: ["$m3"] }), crash, news("bob", G, { ids: ["$m3"] })], ["alice", "bob", "carl"]),
  s("opening a long conversation at its end leaves the rest new", "CONVERSATIONS 6", ["ada"], [
    say("alice", G, "One.", "m1"), say("alice", G, "Two.", "m2"), say("alice", G, "Three.", "m3"), read("bob", G, { newest: 1 }), news("bob", G, { has: ["$m1", "$m2"] }), read("bob", G), news("bob", G, { ids: [] })], ["alice", "bob"]),
],
"8-tasks": [
  s("a Task starts open, is done, and reopening brings back its assignee", "TASKS 2", ["ada"], [
    ...atWork(), stands("$k1", { state: "open", assignee: "ada", waits: null, held_up: false }), finish("$t1", "$k1", "The importer reads both."), stands("$k1", { state: "done", assignee: "ada", result: "The importer reads both." }),
    end("$t1"), reopen("alice", "$k1", "It fails on empty files."), stands("$k1", { state: "open", assignee: "ada" }), wakes(turn("ada", K("$k1"), 0, "task"))]),
  s("a change that does not fit the state is refused", "TASKS 2", ["ada"], [
    ...atWork(), reopen("alice", "$k1", "Again.", no), answer("alice", "$k1", undefined, "Yes.", no), finish("$t1", "$k1"), ask("$t1", "$k1", "alice", "Is that all?", undefined, no), request("$t1", "$k1", "May I ship it?", undefined, no),
    answer("alice", "$k1", undefined, "Yes.", no), stands("$k1", { state: "done", waits: null })]),
  s("a Task that ends takes its question with it, and reopening does not bring it back", "TASKS 2", ["ada"], [
    ...atWork(), ask("$t1", "$k1", "alice", "v1 or v2?", "q1"), end("$t1"), waitingFor("alice", ["$k1"]), cancel("alice", "$k1", "We drop it."), stands("$k1", { state: "canceled", waits: null, result: "We drop it." }), waitingFor("alice", []),
    answer("alice", "$k1", "$q1", "v2", no), reopen("alice", "$k1", "We do it after all."), stands("$k1", { state: "open", assignee: "ada", waits: null }), answer("alice", "$k1", "$q1", "v2", no), wakes(turn("ada", K("$k1"), 0, "task"))]),
  s("an agent leaves someone else's Task alone", "TASKS 3", ["ada", "bo"], [
    ...atWork(), say("alice", D("bo"), "Have a look around.", "m1"), wakes(turn("bo", D("alice"), 0, "direct", ["$m1"], "t2")), assign("$t2", "$k1", "bo", no), finish("$t2", "$k1", "Done.", no), cancel("$t2", "$k1", "No.", no),
    ask("$t2", "$k1", "alice", "Why?", undefined, no), request("$t2", "$k1", "May I?", undefined, no), stands("$k1", { state: "open", assignee: "ada" }), finish("$t1", "$k1"), reopen("$t2", "$k1", "Again.", no), stands("$k1", { state: "done" })]),
  s("an agent can take a Task nobody has, and the next one is too late", "TASKS 3", ["ada", "bo"], [
    give("alice", "Tidy the docs", undefined, "k1"), say("alice", G, "@ada @bo T1 is free", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t1"), turn("bo", G, 0, "mention", ["$m1"], "t2")),
    assign("$t1", "$k1", "ada"), assign("$t2", "$k1", "bo", no), stands("$k1", { assignee: "ada" }), wakes(turn("ada", K("$k1"), 1, "task"))]),
  s("an agent can hand its Task on, and then it is no longer its own", "TASKS 3", ["ada", "bo"], [...atWork(), assign("$t1", "$k1", "bo"), finish("$t1", "$k1", "Done.", no), assign("$t1", "$k1", "ada", no), stands("$k1", { state: "open", assignee: "bo" })]),
  s("a Task that needs a canceled one is held up until that is done after all", "TASKS 6", ["ada"], [
    give("alice", "Choose the schema", undefined, "k0"), give("alice", "Fix the importer", "ada", "k1", { needs: ["$k0"] }), wakes(), stands("$k1", { state: "open", held_up: true }), cancel("alice", "$k0"), wakes(), stands("$k1", { held_up: true }),
    reopen("alice", "$k0", "Needed after all."), wakes(), finish("alice", "$k0", "v2"), stands("$k1", { held_up: false }), wakes(turn("ada", K("$k1"), 0, "task"))]),
  s("dropping the last need hands over the Task", "TASKS 6", ["ada"], [
    give("alice", "Choose the schema", undefined, "k0"), give("alice", "Fix the importer", "ada", "k1", { needs: ["$k0"] }), cancel("alice", "$k0"), wakes(), drop("alice", "$k1", "$k0"), stands("$k1", { held_up: false }), wakes(turn("ada", K("$k1"), 0, "task", [], "t1")), end("$t1"), wakes()]),
  s("dropping a canceled need is a call of its own when the others are done", "WAKING 6.4", ["ada", "bo"], [
    give("alice", "One", undefined, "k0"), give("alice", "Two", undefined, "k2"), say("alice", D("bo"), "Have the importer fixed after those two.", "m1"), wakes(turn("bo", D("alice"), 0, "direct", ["$m1"], "t1")), give("$t1", "Fix the importer", "ada", "k1", { needs: ["$k0", "$k2"] }), end("$t1"),
    finish("alice", "$k0"), cancel("alice", "$k2"), wakes(), drop("alice", "$k1", "$k2"), wakes(turn("ada", K("$k1"), 0, "task"))]),
  s("what was said while an agent was asked reaches it when it gets the Task instead", "WAKING 6.1", ["ada", "bo"], [
    ...atWork(), ask("$t1", "$k1", "bo", "v1 or v2?"), say("alice", K("$k1"), "Do not publish yet.", "m1"), withdraw("$t1", "$k1"), assign("$t1", "$k1", "bo"), wakes(turn("bo", K("$k1"), 0, ["task", "workroom"], ["$m1"]))]),
  s("what was said while an agent was asked reaches it once when it is given the Task", "WAKING 6.1", ["ada", "bo"], [
    ...atWork(), ask("$t1", "$k1", "bo", "v1 or v2?"), end("$t1"), say("alice", K("$k1"), "Do not publish yet.", "m1"), assign("alice", "$k1", "bo"), drain, { given: { agent: "bo", message: "$m1", times: 1 } }, { given: { agent: "ada", message: "$m1", times: 0 } }]),
  s("an agent's own words are not passed on to it with the Task", "WAKING 6.1", ["ada", "bo"], [
    ...atWork(), say("alice", D("bo"), "Have a look at it.", "m1"), wakes(turn("bo", D("alice"), 0, "direct", ["$m1"], "t2")), say("$t2", K("$k1"), "It fails on empty files.", "m2"), end("$t2"), ask("$t1", "$k1", "alice", "Skip them or fail?"), assign("alice", "$k1", "bo"), wakes(turn("bo", K("$k1"), 0, "task"))]),
  s("two turns that both go on do not keep waking each other", "WAKING 7", ["ada", "bo"], [
    ...atWork(), say("$t1", K("$k1"), "@bo v1 or v2?", "m1"), wakes(turn("bo", K("$k1"), 1, "mention", ["$m1"], "t2")), say("$t2", K("$k1"), "v1, I think.", "m2"), wakes(), say("$t1", K("$k1"), "@bo sure?", "m3"), end("$t1"), wakes(turn("ada", K("$k1"), 2, "workroom", ["$m2"]))]),
  s("dropping one need of two leaves the Task held up", "TASKS 6", ["ada"], [
    give("alice", "One", undefined, "k0"), give("alice", "Two", undefined, "k2"), give("alice", "Fix the importer", "ada", "k1", { needs: ["$k0", "$k2"] }), drop("alice", "$k1", "$k0"), wakes(), stands("$k1", { held_up: true }), finish("alice", "$k2"), wakes(turn("ada", K("$k1"), 0, "task"))]),
  s("a needed Task that is reopened before the other was begun holds it up again", "TASKS 6", ["ada"], [
    give("alice", "Choose the schema", undefined, "k0"), give("alice", "Fix the importer", "ada", "k1", { needs: ["$k0"] }), finish("alice", "$k0", "v2"), reopen("alice", "$k0", "Not v2."), wakes(), stands("$k1", { held_up: true }), finish("alice", "$k0", "v3"), wakes(turn("ada", K("$k1"), 0, "task"))]),
],
"9-asking": [
  s("a question waits for the one asked, who alone can answer", "TASKS 4", ["ada", "bo"], [
    ...atWork(), ask("$t1", "$k1", "bob", "v1 or v2?", "q1"), stands("$k1", { state: "waiting", assignee: "ada", waits: { for: "bob", kind: "answer", id: "$q1", text: "v1 or v2?" } }), waitingFor("bob", ["$k1"]), waitingFor("alice", []), end("$t1"),
    answer("alice", "$k1", "$q1", "v1", no), stands("$k1", { state: "waiting" }), answer("bob", "$k1", "$q1", "v2"), stands("$k1", { state: "open", waits: null }), waitingFor("bob", []), wakes(turn("ada", K("$k1"), 0, "task")), answer("bob", "$k1", "$q1", "v1", no)], ["alice", "bob"]),
  s("the assignee cannot be asked in its own Task", "TASKS 4", ["ada", "bo"], [...atWork(), ask("$t1", "$k1", "ada", "What now?", undefined, no), stands("$k1", { state: "open", waits: null })]),
  s("an answer to a question that was replaced is refused", "TASKS 4", ["ada"], [
    ...atWork(), ask("$t1", "$k1", "alice", "v1 or v2?", "q1"), ask("$t1", "$k1", "alice", "Drop v1 altogether?", "q2"), end("$t1"), stands("$k1", { waits: { id: "$q2", text: "Drop v1 altogether?" } }), answer("alice", "$k1", "$q1", "v1", no), wakes(),
    answer("alice", "$k1", "$q2", "Yes."), wakes(turn("ada", K("$k1"), 0, "task"))]),
  s("a decision ends its request and leaves the question to someone else", "TASKS 4", ["ada"], [
    ...atWork(), request("$t1", "$k1", "May I merge it?", "q1"), ask("$t1", "$k1", "bob", "v1 or v2?", "q2"), end("$t1"), waitingFor("alice", ["$k1"]), waitingFor("bob", ["$k1"]), decide("alice", "$k1", "$q1", true), stands("$k1", { state: "waiting", decisions: [{ approved: true }] }),
    waitingFor("alice", []), waitingFor("bob", ["$k1"]), decide("alice", "$k1", "$q1", false, undefined, no), wakes(turn("ada", K("$k1"), 0, "task", [], "t2")), end("$t2"), answer("bob", "$k1", "$q2", "v2"), stands("$k1", { state: "open", waits: null }), waitingFor("bob", []), wakes(turn("ada", K("$k1"), 0, "task"))], ["alice", "bob"]),
  s("a question to the owner and a request for approval take each other's place", "TASKS 4", ["ada"], [
    ...atWork(), ask("$t1", "$k1", "alice", "v1 or v2?", "q1"), request("$t1", "$k1", "May I merge v2?", "q2"), stands("$k1", { state: "waiting", waits: { for: "alice", kind: "approval", id: "$q2" } }), answer("alice", "$k1", "$q1", "v2", no),
    ask("$t1", "$k1", "alice", "Or rather v3?", "q3"), end("$t1"), decide("alice", "$k1", "$q2", true, undefined, no), answer("alice", "$k1", "$q3", "No, v2."), stands("$k1", { state: "open", waits: null, decisions: [] }), wakes(turn("ada", K("$k1"), 0, "task", [], "t2"))]),
  s("withdrawing takes back all that is open", "TASKS 4", ["ada"], [
    ...atWork(), request("$t1", "$k1", "May I merge it?", "q1"), ask("$t1", "$k1", "bob", "v1 or v2?", "q2"), end("$t1"), withdraw("alice", "$k1"), stands("$k1", { state: "open", waits: null, decisions: [] }), waitingFor("alice", []), waitingFor("bob", []),
    decide("alice", "$k1", "$q1", true, undefined, no), answer("bob", "$k1", "$q2", "v2", no), wakes(turn("ada", K("$k1"), 0, "task"))], ["alice", "bob"]),
  s("a person who withdraws the question sets the assignee going", "TASKS 4", ["ada"], [
    ...atWork(), ask("$t1", "$k1", "alice", "v1 or v2?", "q1"), end("$t1"), wakes(), withdraw("alice", "$k1"), stands("$k1", { state: "open", waits: null }), wakes(turn("ada", K("$k1"), 0, "task")), answer("alice", "$k1", "$q1", "v2", no)]),
  s("the assignee can withdraw its own question, which wakes nobody", "TASKS 4", ["ada", "bo"], [
    ...atWork(), ask("$t1", "$k1", "bo", "v1 or v2?", "q1"), withdraw("$t1", "$k1"), stands("$k1", { state: "open", waits: null }), end("$t1"), wakes()]),
  s("a question stands when the Task changes hands", "TASKS 4", ["ada", "bo"], [
    ...atWork(), ask("$t1", "$k1", "alice", "v1 or v2?"), end("$t1"), assign("alice", "$k1", "bo"), stands("$k1", { state: "waiting", assignee: "bo", waits: { for: "alice", text: "v1 or v2?" } }), answer("alice", "$k1", undefined, "v2"), wakes(turn("bo", K("$k1"), 0, "task"))]),
  s("a Task given to the one that was asked does not wait for its own assignee", "TASKS 4", ["ada", "bo"], [
    ...atWork(), ask("$t1", "$k1", "bo", "v1 or v2?"), end("$t1"), assign("alice", "$k1", "bo"), { op: "task", by: "alice", task: "$k1", stands: { assignee: "bo" }, not: { waits: { for: "bo" } } }]),
  s("a Task given to one of those it asks goes on waiting for the other", "TASKS 4", ["ada", "bo"], [
    ...atWork(), ask("$t1", "$k1", "bo", "v1 or v2?", "q1"), ask("$t1", "$k1", "bob", "Who still reads v1?", "q2"), end("$t1"), assign("alice", "$k1", "bo"), waitingFor("bob", ["$k1"]), wakes(turn("bo", K("$k1"), 0, "task", [], "t2")),
    answer("$t2", "$k1", "$q1", "v2", no), stands("$k1", { state: "waiting", assignee: "bo", waits: { for: "bob" } }), end("$t2"), answer("bob", "$k1", undefined, "Nobody."), stands("$k1", { state: "open", waits: null }), wakes(turn("bo", K("$k1"), 0, "task"))], ["alice", "bob"]),
  s("the owner approves, and the assignee goes on", "TASKS 5", ["ada"], [
    ...atWork(), request("$t1", "$k1", "May I merge it?", "q1"), end("$t1"), stands("$k1", { state: "waiting", waits: { for: "alice", kind: "approval", id: "$q1", text: "May I merge it?" }, decisions: [] }), waitingFor("alice", ["$k1"]), wakes(),
    decide("alice", "$k1", "$q1", true, "After lunch."), stands("$k1", { state: "open", waits: null, decisions: [{ approved: true, by: "alice", asked_by: "ada", request: "May I merge it?", note: "After lunch." }] }), wakes(turn("ada", K("$k1"), 0, "task"))]),
  s("a declined request sets the assignee going too, and stays on record", "TASKS 5", ["ada"], [
    ...atWork(), request("$t1", "$k1", "May I drop the table?", "q1"), end("$t1"), decide("alice", "$k1", "$q1", false, "Not without a copy."), wakes(turn("ada", K("$k1"), 0, "task", [], "t2")), request("$t2", "$k1", "Copied. May I now?", "q2"), end("$t2"), decide("alice", "$k1", "$q2", true),
    finish("alice", "$k1"), stands("$k1", { state: "done", decisions: [{ approved: false, request: "May I drop the table?", note: "Not without a copy." }, { approved: true, request: "Copied. May I now?", note: null }] })]),
  s("only the owner decides: no other person, and no agent", "TASKS 5", ["ada", "bo"], [
    ...atWork(), request("$t1", "$k1", "May I merge it?", "q1"), say("alice", D("bo"), "Something else.", "m1"), wakes(turn("bo", D("alice"), 0, "direct", ["$m1"], "t2")),
    decide("bob", "$k1", "$q1", true, undefined, no), decide("$t2", "$k1", "$q1", true, undefined, no), decide("$t1", "$k1", "$q1", true, undefined, no), answer("bob", "$k1", "$q1", "Go ahead.", no), answer("$t2", "$k1", "$q1", "Go ahead.", no),
    stands("$k1", { state: "waiting", waits: { for: "alice", id: "$q1" }, decisions: [] })], ["alice", "bob"]),
  s("a yes in the workroom approves nothing", "TASKS 5", ["ada"], [
    ...atWork(), request("$t1", "$k1", "May I merge it?", "q1"), end("$t1"), say("alice", K("$k1"), "Yes, go ahead.", "m1"), stands("$k1", { state: "waiting", decisions: [] }), wakes(turn("ada", K("$k1"), 0, "workroom", ["$m1"]))]),
  s("a decision on a request that was replaced is refused", "TASKS 4", ["ada"], [
    ...atWork(), request("$t1", "$k1", "May I merge it?", "q1"), request("$t1", "$k1", "May I merge it and drop the table?", "q2"), end("$t1"), decide("alice", "$k1", "$q1", true, undefined, no), stands("$k1", { state: "waiting", waits: { id: "$q2" }, decisions: [] }), wakes(),
    decide("alice", "$k1", "$q2", false), decide("alice", "$k1", "$q2", true, undefined, no), stands("$k1", { state: "open", decisions: [{ approved: false }] })]),
  s("the same request made again is a new one, which the old card does not approve", "TASKS 4", ["ada"], [
    ...atWork(), request("$t1", "$k1", "May I merge it?", "q1"), withdraw("$t1", "$k1"), request("$t1", "$k1", "May I merge it?", "q2"), end("$t1"), decide("alice", "$k1", "$q1", true, undefined, no), finish("alice", "$k1"), reopen("alice", "$k1", "Once more."), wakes(turn("ada", K("$k1"), 0, "task", [], "t2")),
    request("$t2", "$k1", "May I merge it?", "q3"), decide("alice", "$k1", "$q1", true, undefined, no), decide("alice", "$k1", "$q2", true, undefined, no), stands("$k1", { state: "waiting", decisions: [] }), decide("alice", "$k1", "$q3", true), stands("$k1", { state: "open", decisions: [{ approved: true }] })]),
  s("a question is not a request: approving it is refused", "TASKS 4", ["ada"], [...atWork(), ask("$t1", "$k1", "alice", "Shall I merge it?", "q1"), decide("alice", "$k1", "$q1", true, undefined, no), stands("$k1", { state: "waiting", waits: { kind: "answer" }, decisions: [] })]),
  s("withdrawing or ending a Task approves nothing", "TASKS 5", ["ada"], [
    ...atWork(), request("$t1", "$k1", "May I merge it?", "q1"), end("$t1"), withdraw("alice", "$k1"), stands("$k1", { state: "open", decisions: [] }), decide("alice", "$k1", "$q1", true, undefined, no), wakes(turn("ada", K("$k1"), 0, "task", [], "t2")),
    request("$t2", "$k1", "May I merge it now?", "q2"), cancel("alice", "$k1"), decide("alice", "$k1", "$q2", true, undefined, no), stands("$k1", { state: "canceled", decisions: [] })]),
  s("an approval counts while a needed Task is open again", "TASKS 5", ["ada"], [
    give("alice", "Choose the schema", undefined, "k0"), finish("alice", "$k0", "v2"), give("alice", "Fix the importer", "ada", "k1", { needs: ["$k0"] }), wakes(turn("ada", K("$k1"), 0, "task", [], "t1")), request("$t1", "$k1", "May I merge it?", "q1"), end("$t1"),
    reopen("alice", "$k0", "Not v2."), decide("alice", "$k1", "$q1", true), stands("$k1", { state: "open", decisions: [{ approved: true }] }), drain, finish("alice", "$k0", "v3"), wakes(turn("ada", K("$k1"), 0, "task"))]),
  s("questions, answers and decisions survive the server's death", "TASKS 5", ["ada"], [
    ...atWork(), request("$t1", "$k1", "May I merge it?", "q1"), end("$t1"), crash, stands("$k1", { state: "waiting", waits: { id: "$q1" } }), decide("alice", "$k1", "$q1", true), crash, decide("alice", "$k1", "$q1", true, undefined, no), stands("$k1", { state: "open", decisions: [{ approved: true }] }), wakes(turn("ada", K("$k1"), 0, "task", [], "t2")), end("$t2"), wakes()]),
],
"10-reports": [
  s("a Task made from a message in a channel reports in the thread under it", "TASKS 7", ["ada"], [
    say("alice", G, "The importer fails on empty files.", "m1"), give("alice", "Fix the importer", "ada", "k1", { from: "$m1" }), read("alice", T("$m1"), { shows: [] }), wakes(turn("ada", K("$k1"), 0, "task", [], "t1")), ask("$t1", "$k1", "alice", "Skip them or fail?"),
    read("alice", T("$m1"), { shows: [report("$k1", "waiting", "Skip them or fail?")] }), answer("alice", "$k1", undefined, "Skip."), finish("$t1", "$k1", "Empty files are skipped."),
    read("alice", T("$m1"), { shows: [report("$k1", "waiting", "Skip them or fail?"), report("$k1", "done", "Empty files are skipped.")] }), read("alice", G, { shows: [msg("alice", "The importer fails", "$m1")] })]),
  s("a Task made from a reply reports in the same thread, and one from a workroom there", "TASKS 7", ["ada"], [
    say("alice", G, "Topic", "m1"), say("alice", T("$m1"), "Someone should fix this.", "m2"), give("alice", "Fix this", undefined, "k1", { from: "$m2" }), cancel("alice", "$k1", "Not needed."), read("alice", T("$m1"), { shows: [msg("alice", "Someone should", "$m2"), report("$k1", "canceled", "Not needed.")] }),
    give("alice", "Tidy up", undefined, "k2"), say("alice", K("$k2"), "The attic too.", "m3"), give("alice", "Tidy the attic", undefined, "k3", { from: "$m3" }), finish("alice", "$k3", "It is empty."), read("alice", K("$k2"), { shows: [msg("alice", "The attic too.", "$m3"), report("$k3", "done", "It is empty.")] })]),
  s("what a Task asks an agent stays in the Task", "TASKS 7", ["ada", "bo"], [
    say("alice", G, "The importer fails.", "m1"), give("alice", "Fix the importer", "ada", "k1", { from: "$m1" }), wakes(turn("ada", K("$k1"), 0, "task", [], "t1")), ask("$t1", "$k1", "bo", "v1 or v2?", "q1"), end("$t1"), wakes(turn("bo", K("$k1"), 1, "question", [], "t2")), answer("$t2", "$k1", "$q1", "v2"), read("alice", T("$m1"), { shows: [] })]),
  s("a report wakes nobody, not even who follows the thread or is named in it", "TASKS 7", ["ada", "bo"], [
    say("alice", G, "@ada the importer fails.", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t1")), end("$t1"), give("alice", "Fix the importer", undefined, "k1", { from: "$m1" }), wakes(), finish("alice", "$k1", "Fixed, thanks to @bo and @ada."), wakes(), say("alice", T("$m1"), "Good.", "m2"), wakes(turn("ada", T("$m1"), 0, "followed", ["$m2"]))]),
  s("a report in a direct conversation does not wake the agent there", "TASKS 7", ["ada", "bo"], [
    ...busy(), end("$t1"), give("alice", "Look into it", undefined, "k1", { from: "$m0" }), finish("alice", "$k1", "Nothing there."), wakes(), read("alice", D("ada"), { shows: [msg("alice", "Something long.", "$m0"), report("$k1", "done", "Nothing there.")] })]),
  s("a report in another Task's workroom does not wake its assignee", "TASKS 7", ["ada"], [
    ...atWork(), end("$t1"), say("alice", K("$k1"), "And the exporter?", "m1"), wakes(turn("ada", K("$k1"), 0, "workroom", ["$m1"], "t2")), end("$t2"), give("alice", "Fix the exporter", undefined, "k2", { from: "$m1" }), finish("alice", "$k2", "It was fine."), wakes()]),
  s("a Task made from a direct message is seen by those two alone", "CONVERSATIONS 3", ["ada", "bo"], [
    say("alice", D("ada"), "Between us: the budget.", "m1"), wakes(turn("ada", D("alice"), 0, "direct", ["$m1"], "t1")), give("alice", "Check the budget", "ada", "k1", { from: "$m1", brief: "Ask @bo nothing." }), say("alice", D("bo"), "Have a look around.", "m2"),
    wakes(turn("ada", K("$k1"), 0, "task", [], "t2"), turn("bo", D("alice"), 0, "direct", ["$m2"], "t3")), read("$t3", K("$k1"), no), say("$t3", K("$k1"), "Hello?", undefined, no), stands("$k1", { state: "open" }), { op: "task", turn: "$t3", task: "$k1", ...no },
    assign("alice", "$k1", "bo", no), ask("$t2", "$k1", "bo", "How much?", undefined, no), give("$t3", "Follow up", "bo", undefined, { needs: ["$k1"], ...no }), give("$t3", "Follow up", "bo", undefined, { from: "$m1", ...no }), end("$t3"), say("alice", K("$k1"), "@bo must not know.", "m3"), read("$t2", K("$k1")), end("$t2"), drain, { given: { agent: "bo", message: "$m3", times: 0 } }]),
  s("the workroom has the whole story, in order", "TASKS 8", ["ada", "bo"], [
    give("alice", "Fix the importer", "ada", "k1", { brief: "It fails on empty files." }), wakes(turn("ada", K("$k1"), 0, "task", [], "t1")), ask("$t1", "$k1", "alice", "Skip them or fail?", "q1"), say("alice", K("$k1"), "Let me think."), answer("alice", "$k1", "$q1", "Skip them."),
    request("$t1", "$k1", "May I merge it?", "q2"), decide("alice", "$k1", "$q2", false, "Tests first."), assign("alice", "$k1", "bo"), finish("alice", "$k1", "Merged with tests."), reopen("alice", "$k1", "It fails on folders."),
    read("alice", K("$k1"), { shows: [msg("alice", "It fails on empty files."), msg("alice", "Let me think."), msg("alice", "It fails on folders.")], events: [event("ada", "Skip them or fail?"), event("alice", "Skip them."), event("ada", "May I merge it?"), event("alice", "Tests first."), event("alice", "bo"), event("alice", "Merged with tests.")] })]),
  s("a report of an end holds an agent back, the word that a Task was made does not", "CONVERSATIONS 5", ["ada"], [
    say("alice", G, "The importer fails.", "m1"), ...busy(), read("$t1", G), give("alice", "Fix the importer", undefined, "k1", { from: "$m1" }), speak("$t1", T("$m1"), "I can look at it.", "m2"), finish("alice", "$k1", "Fixed."), speak("$t1", T("$m1"), "I am on it.", undefined, { held: ["$k1"] }), speak("$t1", T("$m1"), "Thanks.", "m3")]),
  s("each question to a person is reported, also one that replaces another", "TASKS 7", ["ada"], [
    say("alice", G, "The importer fails.", "m1"), give("alice", "Fix the importer", "ada", "k1", { from: "$m1" }), wakes(turn("ada", K("$k1"), 0, "task", [], "t1")), ask("$t1", "$k1", "alice", "Skip them or fail?"), ask("$t1", "$k1", "alice", "Shall I skip them?"),
    read("alice", T("$m1"), { shows: [report("$k1", "waiting", "Skip them or fail?"), report("$k1", "waiting", "Shall I skip them?")] })]),
  s("a report holds back everyone but the one whose change it tells of, each report anew", "CONVERSATIONS 5", ["ada", "bo"], [
    say("alice", G, "The importer fails.", "m1"), say("alice", D("ada"), "Have it fixed.", "m2"), wakes(turn("ada", D("alice"), 0, "direct", ["$m2"], "t1")), give("$t1", "Fix the importer", "bo", "k1", { from: "$m1" }), wakes(turn("bo", K("$k1"), 1, "task", [], "t2")), ask("$t2", "$k1", "alice", "Skip them or fail?"),
    speak("$t1", T("$m1"), "bo is on it.", undefined, { held: ["$k1"] }), speak("$t2", T("$m1"), "I asked in the Task.", "m3"), cancel("alice", "$k1", "Not needed."), speak("$t1", T("$m1"), "bo is on it.", undefined, { held: ["$k1", "$m3"] })]),
  s("a report is new to a person until they read it", "CONVERSATIONS 6", ["ada"], [
    say("alice", G, "The importer fails.", "m1"), ...atWork("k9", "t1", "Something else"), give("alice", "Fix the importer", "ada", "k1", { from: "$m1" }), wakes(turn("ada", K("$k1"), 0, "task", [], "t2")), read("alice", T("$m1")), news("alice", T("$m1"), { ids: [] }), finish("$t2", "$k1", "Fixed."), news("alice", T("$m1"), { ids: ["$k1"] }), read("alice", T("$m1")), news("alice", T("$m1"), { ids: [] })]),
  s("an answer counts while a needed Task is open again", "TASKS 4", ["ada"], [
    give("alice", "Choose the schema", undefined, "k0"), finish("alice", "$k0", "v2"), give("alice", "Fix the importer", "ada", "k1", { needs: ["$k0"] }), wakes(turn("ada", K("$k1"), 0, "task", [], "t1")), ask("$t1", "$k1", "alice", "Skip empty files?", "q1"), end("$t1"), reopen("alice", "$k0", "Not v2."),
    answer("alice", "$k1", "$q1", "Yes."), stands("$k1", { state: "open", waits: null }), drain, finish("alice", "$k0", "v3"), wakes(turn("ada", K("$k1"), 0, "task"))]),
],
};
