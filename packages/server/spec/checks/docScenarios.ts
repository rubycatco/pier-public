/** The scenarios of DOCUMENTS.md and REFERENCES.md. DRIVER.md says what each step means. */

import type { Scenario, Step } from "./scenarios.ts";

type Place = Readonly<Record<string, string>>;
type Extra = Readonly<Record<string, unknown>>;

// `$name` stands for the id a step was given with `as`, and `{{name}}` inside a text for what `name` answered.
const G: Place = { channel: "general" };
const D = (handle: string): Place => ({ direct: handle });
const T = (id: string): Place => ({ thread: id });
const K = (id: string): Place => ({ task: id });
/** The conversation of the Doc `d1`. */
const TALK: Place = { doc: "$d1" };
/** A person by handle, or a turn by `$name`. */
const who = (by: string): Extra => (by.startsWith("$") ? { turn: by } : { by });
const as = (name: string | undefined): Extra => (name === undefined ? {} : { as: name });
const no: Extra = { refused: true };
const crash: Step = { crash: true };
const say = (by: string, to: Place, text: string, name?: string, extra: Extra = {}): Step => ({ op: "send", ...who(by), to, text, ...as(name), ...extra });
const wakes = (...turns: readonly Step[]): Step => ({ wakes: turns });
const turn = (agent: string, where: Place, hop: number, why: string, messages: readonly string[] = [], name?: string): Step => ({ agent, in: where, hop, why: [why], messages, ...as(name) });
const end = (t: string, ok = true): Step => ({ op: "end", turn: t, ok });
const give = (by: string, title: string, name: string | undefined, extra: Extra = {}): Step => ({ op: "create_task", ...who(by), title, ...extra, ...as(name) });
/** The Doc `d1`, or another. */
const make = (by: string, text: string, extra: Extra = {}, name = "d1"): Step => ({ op: "create_doc", ...who(by), title: "Plan", text, ...extra, as: name });
const look = (by: string, extra: Extra): Step => ({ op: "read_doc", ...who(by), doc: "$d1", ...extra });
/** The text is now this, and nothing else. */
const holds = (text: string, version: number): Step => look("alice", { is: text, stands: { version } });
const edits = (...pairs: readonly (readonly [string, string])[]): Extra => ({ edits: pairs.map(([old, next]) => ({ old, new: next })) });
const edit = (by: string, old: string, next: string, extra: Extra = {}): Step => ({ op: "edit_doc", ...who(by), doc: "$d1", ...edits([old, next]), ...extra });
const write = (by: string, base: number, text: string, extra: Extra = {}): Step => ({ op: "write_doc", ...who(by), doc: "$d1", base, text, ...extra });
const comment = (by: string, on: string | undefined, text: string, name?: string, extra: Extra = {}): Step => ({ op: "comment", ...who(by), doc: "$d1", ...(on === undefined ? {} : { on }), text, ...as(name), ...extra });
const reply = (by: string, to: string, text: string, name?: string, extra: Extra = {}): Step => comment(by, undefined, text, name, { reply_to: to, ...extra });
const resolve = (by: string, id: string): Step => ({ op: "resolve", ...who(by), doc: "$d1", comment: id });
const settle = (by: string): Step => ({ op: "settle_doc", ...who(by), doc: "$d1" });
const nameOf = (of: Place, name: string): Step => ({ op: "name", of, as: name });
/** What names it, for that reader. A Doc or a message that names it several times is there once. */
const named = (by: string, of: Place, mentions: readonly Place[], extra: Extra = {}): Step => ({ op: "links", by, of, mentions, stands: { count: mentions.length }, ...extra });
const M = (id: string): Place => ({ message: id });
const d1: Place = { doc: "$d1" };
const s = (name: string, spec: string, agents: readonly string[], steps: readonly Step[], people?: readonly string[]): Scenario => ({
  name, spec, ...(people === undefined ? {} : { people }), agents, channels: { general: agents }, steps,
});
const TWO = ["alice", "bob"];

/** The agent is at work in its direct conversation with alice. */
const busy = (agent = "ada", name = "t1"): Step[] => [say("alice", D(agent), "Something long.", `m_${name}`), wakes(turn(agent, D("alice"), 0, "direct", [`$m_${name}`], name))];
/** ada wrote the Doc and is done. */
const written = (text: string, extra: Extra = {}): Step[] => [...busy(), make("$t1", text, extra), end("$t1")];

export const DOC_SCENARIOS: Readonly<Record<string, readonly Scenario[]>> = {
"17-docs": [
  s("a change by quoting makes the next version, and the owner can still read the one before", "DOCUMENTS 2", ["ada"], [
    ...busy(), make("$t1", "Ship in May.\n\nTell everyone."), edit("$t1", "in May", "in June", { stands: { version: 2 } }), holds("Ship in June.\n\nTell everyone.", 2), look("alice", { version: 1, is: "Ship in May.\n\nTell everyone." })]),
  s("an edit whose old text is missing, there twice or the same as the new is skipped, and the others are made", "DOCUMENTS 2", ["ada"], [
    ...busy(), make("$t1", "One.\n\nTwo.\n\nTwo.\n\nThree."),
    { op: "edit_doc", turn: "$t1", doc: "$d1", ...edits(["Two.", "2."], ["Nine.", "9."], ["One.", "One."], ["Three.", "3."]), stands: { version: 2, skipped: [0, 1, 2] } }, holds("One.\n\nTwo.\n\nTwo.\n\n3.", 2)]),
  s("each edit is made in the text that those before it have left", "DOCUMENTS 2", ["ada"], [
    ...busy(), make("$t1", "One.\n\nTwo."), { op: "edit_doc", turn: "$t1", doc: "$d1", ...edits(["One.", "Uno."], ["Uno.", "Eins."]), stands: { version: 2, skipped: [] } }, holds("Eins.\n\nTwo.", 2)]),
  s("a change of which no edit fits is refused, and changes nothing", "DOCUMENTS 2", ["ada"], [
    ...busy(), make("$t1", "One.\n\nTwo.\n\nTwo."), edit("$t1", "Two.", "2.", no), edit("$t1", "Three.", "3.", no), edit("alice", "Two.", "2.", no), holds("One.\n\nTwo.\n\nTwo.", 1)]),
  s("what two have changed in different places is put together", "DOCUMENTS 3", ["ada"], [
    ...busy(), make("alice", "One.\n\nTwo.\n\nThree."), edit("$t1", "One.", "Uno."), write("alice", 1, "One.\n\nTwo.\n\nDrei.\n\nFour.", { stands: { version: 3 } }), holds("Uno.\n\nTwo.\n\nDrei.\n\nFour.", 3)]),
  s("what two have added at the same place all stays, and is there once when it is the same", "DOCUMENTS 3", ["ada"], [
    make("alice", "One.\n\nTwo."), write("bob", 1, "One.\n\nBob.\n\nTwo."), write("alice", 1, "One.\n\nAlice.\n\nTwo."), holds("One.\n\nBob.\n\nAlice.\n\nTwo.", 3),
    write("bob", 3, "One.\n\nBob.\n\nAlice.\n\nTwo.\n\nBoth."), write("alice", 3, "One.\n\nBob.\n\nAlice.\n\nTwo.\n\nBoth."), holds("One.\n\nBob.\n\nAlice.\n\nTwo.\n\nBoth.", 4)], TWO),
  s("a block that one has changed and another removed is a conflict", "DOCUMENTS 3", ["ada"], [
    make("alice", "One.\n\nTwo."), edit("bob", "Two.", "2."), write("alice", 1, "One.", no), holds("One.\n\n2.", 2),
    make("alice", "One.\n\nTwo.", {}, "d2"), write("bob", 1, "One.", { doc: "$d2" }), write("alice", 1, "One.\n\n2.", { doc: "$d2", ...no }), look("alice", { doc: "$d2", is: "One.", stands: { version: 2 } })], TWO),
  s("a text that changes nothing makes no version, and is not refused", "DOCUMENTS 3", ["ada"], [
    make("alice", "One.\n\nTwo."), write("alice", 1, "One.\n\nTwo.", { stands: { version: 1 } }), settle("alice"), write("alice", 1, "One.\n\nTwo.", { stands: { version: 1 } }), look("alice", { stands: { version: 1, settled: true } })]),
  s("two items of one list are two blocks", "DOCUMENTS 3", ["ada"], [
    ...busy(), make("alice", "- one\n- two\n- three"), edit("$t1", "- one", "- uno"), write("alice", 1, "- one\n- two\n- drei"), holds("- uno\n- two\n- drei", 3)]),
  s("when two have changed the same place in different ways, the second is refused and nothing of it is stored", "DOCUMENTS 3", ["ada"], [
    ...busy(), make("alice", "One.\n\nTwo."), edit("$t1", "One.", "Uno."), write("alice", 1, "Eins.\n\nTwo.\n\nThree.", no), holds("Uno.\n\nTwo.", 2)]),
  s("an agent's whole text does not change what another wrote, unless it quotes it", "DOCUMENTS 3", ["ada"], [
    ...busy(), make("alice", "Mine.\n\nAlso mine."), write("$t1", 1, "Better.\n\nAlso mine.\n\nNew.", no), holds("Mine.\n\nAlso mine.", 1), edit("$t1", "Mine.", "Better."), holds("Better.\n\nAlso mine.", 2)]),
  s("an agent's whole text does not remove what another wrote", "DOCUMENTS 3", ["ada"], [...busy(), make("alice", "Mine.\n\nAlso mine."), write("$t1", 1, "Mine.", no), holds("Mine.\n\nAlso mine.", 1)]),
  s("an agent that leaves what others wrote gets the rest of its text in", "DOCUMENTS 3", ["ada"], [
    ...busy(), make("alice", "Mine.\n\nAlso mine."), write("$t1", 1, "Better.\n\nAlso mine.\n\nNew.", { keep_others: true }), holds("Mine.\n\nAlso mine.\n\nNew.", 2)]),
  s("leaving what others wrote settles no conflict", "DOCUMENTS 3", ["ada"], [
    ...busy(), make("$t1", "One.\n\nTwo."), edit("alice", "One.", "Uno."), write("$t1", 1, "Eins.\n\nZwei.", { keep_others: true, ...no }), holds("Uno.\n\nTwo.", 2)]),
  s("whoever changed a block last is its author", "DOCUMENTS 3", ["ada"], [
    ...busy(), make("alice", "One.\n\nTwo."), edit("$t1", "One.", "Uno."), write("$t1", 2, "Eins.\n\nTwo."), holds("Eins.\n\nTwo.", 3), edit("alice", "Eins.", "One."), write("$t1", 4, "Uno.\n\nTwo.", no)]),
  s("a person's whole text may change what others wrote", "DOCUMENTS 3", ["ada"], [...busy(), make("$t1", "One.\n\nTwo."), write("alice", 1, "Uno."), holds("Uno.", 2)]),
  s("a Doc kept in a direct conversation is there for its two alone", "DOCUMENTS 1", ["ada", "bo"], [
    ...busy(), ...busy("bo", "t2"), make("alice", "Secret.", { in: D("ada") }), look("$t1", { is: "Secret." }), edit("$t1", "Secret.", "Top secret."),
    look("bob", no), look("$t2", no), edit("$t2", "Top secret.", "Open.", no), comment("bob", undefined, "Hm.", undefined, no), { op: "read", by: "bob", in: TALK, ...no }, holds("Top secret.", 2)], TWO),
  s("a Doc without a home, or in a channel, is there for everyone", "DOCUMENTS 1", ["ada"], [
    ...busy(), make("alice", "Open."), make("alice", "Open too.", { in: G }, "d2"), look("bob", { is: "Open." }), look("$t1", { is: "Open." }), look("bob", { doc: "$d2", is: "Open too." }), edit("bob", "Open.", "Wide open."), holds("Wide open.", 2)], TWO),
  s("a change is recorded in the Doc's conversation and calls on nobody", "DOCUMENTS 4", ["ada"], [
    ...written("One.\n\nTwo."), edit("alice", "One.", "@ada one."), wakes(), { op: "read", by: "alice", in: TALK, shows: [], events: [{ kind: "event", by: "alice" }] }]),
  s("a comment about a passage calls on its author alone", "DOCUMENTS 5", ["ada", "bo"], [
    ...busy(), ...busy("bo", "t2"), make("$t1", "One.\n\nTwo."), edit("$t2", "Two.", "Zwei."), end("$t1"), end("$t2"), wakes(),
    comment("alice", "One.", "Why one?", "c1"), wakes(turn("ada", TALK, 0, "mention", ["$c1"])), comment("alice", "Zwei.", "Why two?", "c2"), wakes(turn("bo", TALK, 0, "mention", ["$c2"]))]),
  s("a comment about the whole Doc calls on all whose words are in it", "DOCUMENTS 5", ["ada", "bo", "cy"], [
    ...busy(), ...busy("bo", "t2"), ...busy("cy", "t3"), make("$t1", "One.\n\nTwo.\n\nThree."), edit("$t3", "Two.", "Deux."), edit("$t2", "Deux.", "Zwei."), end("$t1"), end("$t2"), end("$t3"),
    comment("alice", undefined, "Too long.", "c1"), wakes(turn("ada", TALK, 0, "mention", ["$c1"]), turn("bo", TALK, 0, "mention", ["$c1"]))]),
  s("a comment also calls on those it mentions, but not on one who cannot see the Doc", "DOCUMENTS 5", ["ada", "bo"], [
    make("alice", "One."), comment("alice", "One.", "@bo is that so?", "c1"), wakes(turn("bo", TALK, 0, "mention", ["$c1"], "t1")), end("$t1"),
    make("alice", "Two.", { in: D("ada") }, "d2"), comment("alice", "Two.", "@bo @ada and that?", "c2", { doc: "$d2" }), wakes(turn("ada", { doc: "$d2" }, 0, "mention", ["$c2"]))]),
  s("a reply calls on those who wrote in that comment thread", "DOCUMENTS 5", ["ada", "bo"], [
    ...written("One.\n\nTwo."), comment("alice", "One.", "@bo your view?", "c1"), wakes(turn("ada", TALK, 0, "mention", ["$c1"], "t2"), turn("bo", TALK, 0, "mention", ["$c1"], "t3")),
    reply("$t3", "$c1", "It is one."), end("$t2"), end("$t3"), wakes(), reply("alice", "$c1", "Are you sure?", "c3"), wakes(turn("bo", TALK, 0, "mention", ["$c3"]))]),
  s("agents answering each other's comments come to an end", "DOCUMENTS 5", ["ada", "bo"], [
    ...written("One."), comment("alice", "One.", "@bo ask ada.", "c1"), wakes(turn("ada", TALK, 0, "mention", ["$c1"], "a0"), turn("bo", TALK, 0, "mention", ["$c1"], "b0")), end("$a0"),
    reply("$b0", "$c1", "@ada really?", "c2"), end("$b0"), wakes(turn("ada", TALK, 1, "mention", ["$c2"], "a1")), reply("$a1", "$c1", "Yes.", "c3"), end("$a1"), wakes(turn("bo", TALK, 2, "mention", ["$c3"], "b2")),
    reply("$b2", "$c1", "Really?", "c4"), end("$b2"), wakes(turn("ada", TALK, 3, "mention", ["$c4"], "a3")), reply("$a3", "$c1", "Yes!", "c5", { not_woken: ["bo"] }), end("$a3"), wakes()]),
  s("an ordinary message about a Doc calls only on those it mentions", "DOCUMENTS 5", ["ada", "bo"], [
    ...written("One."), say("alice", TALK, "This is about the Doc.", "m1"), wakes(), say("alice", TALK, "@bo have a look.", "m2"), wakes(turn("bo", TALK, 0, "mention", ["$m2"]))]),
  s("a comment has to quote what is there exactly once", "DOCUMENTS 5", ["ada"], [
    make("alice", "One.\n\nTwo.\n\nTwo."), comment("alice", "Three.", "Where?", undefined, no), comment("alice", "Two.", "Which?", undefined, no), { op: "read", by: "alice", in: TALK, shows: [] }]),
  s("a comment outlives its words, and says in which version they went", "DOCUMENTS 5", ["ada"], [
    make("alice", "One.\n\nTwo."), comment("alice", "One.", "Why?", "c1"), edit("alice", "Two.", "Zwei."), look("alice", { stands: { comments: [{ id: "$c1", on: "One.", text: "Why?", resolved: false, changed_in: null }] } }),
    edit("alice", "One.", "Uno."), edit("alice", "Zwei.", "Two."), look("alice", { stands: { comments: [{ id: "$c1", on: "One.", text: "Why?", resolved: false, changed_in: 3 }] } })]),
  s("a reply opens a resolved comment thread again", "DOCUMENTS 5", ["ada"], [
    make("alice", "One."), comment("bob", "One.", "Why?", "c1"), resolve("alice", "$c1"), look("alice", { stands: { comments: [{ id: "$c1", resolved: true }] } }),
    reply("bob", "$c1", "I still wonder.", "c2"), look("alice", { stands: { comments: [{ id: "$c1", resolved: false }, { id: "$c2", reply_to: "$c1" }] } })], TWO),
  s("an unread comment holds back a change to its passage, and once shown no longer", "DOCUMENTS 6", ["ada"], [
    ...busy(), make("$t1", "One.\n\nTwo."), look("$t1", {}), comment("alice", "One.", "Not one.", "c1"), edit("$t1", "One.", "Uno.", no), holds("One.\n\nTwo.", 1), edit("$t1", "One.", "Uno."), holds("Uno.\n\nTwo.", 2)]),
  s("a comment about another passage holds nothing back", "DOCUMENTS 6", ["ada"], [
    ...busy(), make("$t1", "One.\n\nTwo."), comment("alice", "One.", "Not one."), edit("$t1", "Two.", "Zwei."), holds("One.\n\nZwei.", 2), write("$t1", 2, "Uno.\n\nZwei.", no)]),
  s("an unread reply holds back a change anywhere in the block, until the words it is about are gone", "DOCUMENTS 6", ["ada"], [
    ...busy(), make("alice", "One. And more.\n\nTwo."), comment("alice", "One.", "Not one.", "c1"), look("$t1", {}), reply("bob", "$c1", "Why not?"), edit("$t1", "Two.", "Zwei."), edit("$t1", "And more.", "And less.", no),
    edit("alice", "One.", "Uno."), reply("bob", "$c1", "I see."), edit("$t1", "Uno.", "Eins."), holds("Eins. And more.\n\nZwei.", 4)], TWO),
  s("an unread comment about the whole Doc holds back every change by an agent, and none by a person", "DOCUMENTS 6", ["ada"], [
    ...busy(), make("$t1", "One.\n\nTwo."), comment("alice", undefined, "All wrong."), edit("$t1", "Two.", "Zwei.", no), edit("bob", "Two.", "Deux."), holds("One.\n\nDeux.", 2)], TWO),
  s("a comment that was read with the Doc holds nothing back", "DOCUMENTS 6", ["ada"], [
    ...busy(), make("$t1", "One."), comment("alice", "One.", "Not one."), look("$t1", {}), edit("$t1", "One.", "Uno."), holds("Uno.", 2)]),
  s("a resolved comment holds nothing back, until someone replies", "DOCUMENTS 6", ["ada"], [
    ...busy(), make("$t1", "One.\n\nTwo."), comment("alice", "One.", "Not one.", "c1"), resolve("alice", "$c1"), edit("$t1", "One.", "One!"), comment("alice", "Two.", "Not two.", "c2"), resolve("alice", "$c2"), reply("bob", "$c2", "But it is.", "c3"),
    edit("$t1", "Two.", "Zwei.", no), holds("One!\n\nTwo.", 2)], TWO),
  s("a settled Doc changes only for one who says that it is opened again", "DOCUMENTS 7", ["ada"], [
    ...busy(), make("alice", "One.\n\nTwo."), settle("alice"), look("alice", { stands: { settled: true } }), edit("$t1", "One.", "Uno.", no), edit("alice", "One.", "Uno.", no), write("alice", 1, "Uno.\n\nTwo.", no), holds("One.\n\nTwo.", 1),
    edit("$t1", "One.", "Uno.", { reopen: true }), look("alice", { stands: { settled: false } }), edit("$t1", "Two.", "Zwei."), holds("Uno.\n\nZwei.", 3)]),
  s("a settled Doc can still be commented on", "DOCUMENTS 7", ["ada"], [
    ...written("One."), comment("alice", "One.", "Fine.", "c0"), wakes(turn("ada", TALK, 0, "mention", ["$c0"], "t2")), end("$t2"), settle("alice"), look("alice", { stands: { settled: true, comments: [{ id: "$c0", resolved: false }] } }),
    comment("alice", "One.", "Or not.", "c1"), wakes(turn("ada", TALK, 0, "mention", ["$c1"]))]),
  s("a reply to a comment carries the versions made for it, once", "DOCUMENTS 8", ["ada"], [
    ...written("One.\n\nTwo."), comment("alice", "One.", "Not one.", "c1"), wakes(turn("ada", TALK, 0, "mention", ["$c1"], "t2")), look("$t2", {}), edit("$t2", "One.", "Uno."), edit("$t2", "Two.", "Dos."),
    reply("$t2", "$c1", "Changed.", "c2"), reply("$t2", "$c1", "Both.", "c3"),
    { op: "read", by: "alice", in: TALK, shows: [{ id: "$c1", changed: null }, { id: "$c2", changed: [{ doc: "$d1", from: 1, to: 3 }] }, { id: "$c3", changed: null }] }]),
  s("what a turn in a Task says there carries its versions, and what it says elsewhere does not", "DOCUMENTS 8", ["ada"], [
    make("alice", "One."), give("alice", "Translate it", "k1", { assignee: "ada" }), wakes(turn("ada", K("$k1"), 0, "task", [], "t1")), edit("$t1", "One.", "Uno."),
    say("$t1", G, "Nearly done.", "m1"), say("$t1", K("$k1"), "It is translated.", "m2"),
    { op: "read", by: "alice", in: G, shows: [{ id: "$m1", changed: null }] }, { op: "read", by: "alice", in: K("$k1"), shows: [{ id: "$m2", changed: [{ doc: "$d1", from: 1, to: 2 }] }] }]),
  s("versions by others are not carried as the turn's own, and a message that is held back uses none up", "DOCUMENTS 8", ["ada"], [
    make("alice", "One.\n\nTwo.\n\nThree."), give("alice", "Translate it", "k1", { assignee: "ada" }), wakes(turn("ada", K("$k1"), 0, "task", [], "t1")), edit("$t1", "One.", "Uno."), edit("alice", "Two.", "Deux."), edit("$t1", "Three.", "Drei."),
    make("$t1", "Words.", {}, "d2"), say("alice", K("$k1"), "Wait.", "m1"), say("$t1", K("$k1"), "Done?", undefined, { check: true, held: ["$m1"] }), say("$t1", K("$k1"), "Done.", "m2", { check: true }),
    { op: "read", by: "alice", in: K("$k1"), shows: [{ id: "$m1", changed: null }, { id: "$m2", changed: [{ doc: "$d1", from: 1, to: 2 }, { doc: "$d1", from: 3, to: 4 }, { doc: "$d2", from: 0, to: 1 }] }] }]),
  s("whoever cannot see the Doc is not told that it was changed", "DOCUMENTS 8", ["ada"], [
    make("alice", "One.", { in: D("ada") }), give("alice", "Translate it", "k1", { assignee: "ada" }), wakes(turn("ada", K("$k1"), 0, "task", [], "t1")), edit("$t1", "One.", "Uno."), say("$t1", K("$k1"), "It is translated.", "m1"),
    { op: "read", by: "alice", in: K("$k1"), shows: [{ id: "$m1", changed: [{ doc: "$d1" }] }] }, { op: "read", by: "bob", in: K("$k1"), shows: [{ id: "$m1", changed: null }] }], TWO),
  s("a reply to a comment deals with the call, also from a turn elsewhere", "WAKING 7", ["ada"], [
    ...busy(), make("$t1", "One."), comment("alice", "One.", "Not one.", "c1"), look("$t1", {}), { op: "read", turn: "$t1", in: TALK }, reply("$t1", "$c1", "True, I will see to it."), end("$t1"), wakes()]),
  s("a Doc, its versions and its comments are there after a crash", "SPEC 5", ["ada"], [
    ...written("One.\n\nTwo."), edit("alice", "One.", "Uno."), comment("alice", "Two.", "Why?", "c1"), crash, holds("Uno.\n\nTwo.", 2), look("alice", { version: 1, is: "One.\n\nTwo." }),
    look("alice", { stands: { comments: [{ id: "$c1", on: "Two.", text: "Why?", resolved: false }] } }), wakes(turn("ada", TALK, 0, "mention", ["$c1"]))]),
],
"18-references": [
  s("what names a Task is found from the Task, wherever it is written", "REFERENCES 3", ["ada"], [
    give("alice", "Fix the importer", "k1"), nameOf(K("$k1"), "K"), named("alice", K("$k1"), []), say("alice", G, "Is {{K}} done?", "m1"), say("alice", T("$m1"), "I mean {{K}}. {{K}}!", "m2"), say("alice", D("ada"), "See {{K}}.", "m3"),
    make("alice", "The importer: {{K}}"), comment("alice", "The importer", "{{K}} is late.", "c1"), give("alice", "Another", "k2", { brief: "As in {{K}}." }), { op: "links", by: "alice", of: K("$k1"), stands: { count: 6 } }]),
  s("what names a Doc or a message is found from there", "REFERENCES 3", ["ada"], [
    make("alice", "One."), say("alice", G, "Topic", "m1"), nameOf(d1, "D"), nameOf(M("$m1"), "M"), say("alice", D("ada"), "Read {{D}} first.", "m2"), say("alice", D("ada"), "And {{M}}.", "m3"),
    named("alice", d1, [M("$m2")]), named("alice", M("$m1"), [M("$m3")]), edit("alice", "One.", "As said in {{M}}."), named("alice", M("$m1"), [M("$m3"), d1])]),
  s("a reply in a thread, a comment and a direct message can be named too", "REFERENCES 1", ["ada"], [
    say("alice", G, "Topic", "m1"), say("alice", T("$m1"), "A reply", "m2"), make("alice", "One."), comment("alice", "One.", "Why?", "c1"), say("alice", D("ada"), "Between us", "m3"),
    nameOf(M("$m2"), "R"), nameOf(M("$c1"), "C"), nameOf(M("$m3"), "S"), say("alice", D("ada"), "{{R}}", "m4"), say("alice", D("ada"), "{{C}}", "m5"), say("alice", D("ada"), "{{S}}", "m6"),
    named("alice", M("$m2"), [M("$m4")]), named("alice", M("$c1"), [M("$m5")]), named("alice", M("$m3"), [M("$m6")])]),
  s("a reader is not shown what names it where they cannot look, and not told how much", "REFERENCES 3", ["ada", "bo"], [
    give("alice", "Fix the importer", "k1"), nameOf(K("$k1"), "K"), say("alice", G, "Is {{K}} done?", "m1"), say("alice", D("ada"), "Not a word about {{K}}.", "m2"), make("alice", "Why {{K}} is late", { in: D("ada") }),
    named("alice", K("$k1"), [M("$m1"), M("$m2"), d1]), named("bob", K("$k1"), [M("$m1")])], TWO),
  s("a message that is listed because it names a thing is not read by that", "REFERENCES 3", ["ada"], [
    give("alice", "Fix the importer", "k1"), nameOf(K("$k1"), "K"), { op: "read", by: "alice", in: G }, say("bob", G, "Is {{K}} done?", "m1"), say("bob", G, "Lunch?", "m2"),
    named("alice", K("$k1"), [M("$m1")]), { op: "new", by: "alice", in: G, ids: ["$m1", "$m2"] }], TWO),
  s("nobody can ask what names a thing they cannot see", "REFERENCES 3", ["ada"], [
    say("alice", D("ada"), "A secret", "m1"), make("alice", "Secret.", { in: D("ada") }), give("alice", "Secret work", "k1", { from: "$m1" }), nameOf(d1, "D"), say("bob", G, "What is {{D}}?", "m2"),
    { op: "links", by: "bob", of: M("$m1"), ...no }, { op: "links", by: "bob", of: d1, ...no }, { op: "links", by: "bob", of: K("$k1"), ...no }, named("alice", d1, [M("$m2")])], TWO),
  s("a name in code does not count, and one in a quote does", "REFERENCES 2", ["ada"], [
    give("alice", "Fix the importer", "k1"), nameOf(K("$k1"), "K"), say("alice", G, "Type `{{K}}` there."), say("alice", G, "Like this:\n\n```\n{{K}}\n```\n"), make("alice", "How to write it:\n\n```\n{{K}}\n```\n"), named("alice", K("$k1"), []),
    say("alice", G, "> what about {{K}}?\n\nIt is done.", "m1"), named("alice", K("$k1"), [M("$m1")])]),
  s("a longer name is another name", "REFERENCES 1", ["ada"], [
    give("alice", "Fix the importer", "k1"), nameOf(K("$k1"), "K"), say("alice", G, "See {{K}}0 and {{K}}23."), say("alice", G, "See {{K}}.", "m1"), say("alice", G, "({{K}})", "m2"), named("alice", K("$k1"), [M("$m1"), M("$m2")])]),
  s("a Doc counts by its text as it is now", "REFERENCES 2", ["ada"], [
    give("alice", "Fix the importer", "k1"), nameOf(K("$k1"), "K"), make("alice", "First {{K}}.\n\nThen the rest."), named("alice", K("$k1"), [d1]), edit("alice", "First {{K}}.", "First nothing."), named("alice", K("$k1"), []),
    edit("alice", "the rest", "{{K}} after all"), named("alice", K("$k1"), [d1])]),
  s("a Doc that names a thing on several lines is listed and counted once", "REFERENCES 3", ["ada"], [
    give("alice", "Fix the importer", "k1"), nameOf(K("$k1"), "K"), make("alice", "First {{K}}.\n\nThen {{K}} again, and {{K}}."), say("alice", G, "{{K}}, I said {{K}}!", "m1"), named("alice", K("$k1"), [d1, M("$m1")])]),
  s("a name calls on nobody", "REFERENCES 1", ["ada"], [
    give("alice", "Fix the importer", "k1", { assignee: "ada" }), wakes(turn("ada", K("$k1"), 0, "task", [], "t1")), end("$t1"), make("alice", "One."), nameOf(K("$k1"), "K"), nameOf(d1, "D"), say("alice", G, "What of {{K}} and {{D}}?"), edit("alice", "One.", "{{K}}"), wakes()]),
  s("what the system itself reports of a Task does not count", "REFERENCES 2", ["ada"], [
    say("alice", G, "The importer fails.", "m1"), give("alice", "Fix the importer", "k1", { from: "$m1" }), { op: "finish", by: "alice", task: "$k1", text: "Done." }, named("alice", K("$k1"), [])]),
  s("the name of a section counts for its Doc", "REFERENCES 1", ["ada"], [make("alice", "# Plan\n\n## Merging\n\nOne."), nameOf({ doc: "$d1", section: "Merging" }, "S"), say("alice", G, "As {{S}} says.", "m1"), named("alice", d1, [M("$m1")])]),
  s("a message lists the Tasks that came from it, and a Task those that need it", "REFERENCES 4", ["ada"], [
    say("alice", G, "Two things to do.", "m1"), give("alice", "One", "k1", { from: "$m1" }), give("alice", "Two", "k2", { from: "$m1", needs: ["$k1"] }), { op: "links", by: "alice", of: M("$m1"), tasks: ["$k1", "$k2"] }, { op: "links", by: "alice", of: K("$k1"), tasks: ["$k2"] }, { op: "links", by: "alice", of: K("$k2"), tasks: [] }]),
  s("a Task made from what is said about another, or about a Doc, neither needs the one nor is for the other", "REFERENCES 4", ["ada"], [
    give("alice", "One", "k1"), say("alice", K("$k1"), "And one more.", "m1"), give("alice", "Two", "k2", { from: "$m1" }), { op: "links", by: "alice", of: K("$k1"), tasks: [] }, { op: "links", by: "alice", of: M("$m1"), tasks: ["$k2"] },
    make("alice", "One."), comment("alice", "One.", "Make it two.", "c1"), give("alice", "Three", "k3", { from: "$c1" }), { op: "links", by: "alice", of: d1, tasks: [] }, { op: "links", by: "alice", of: M("$c1"), tasks: ["$k3"] }]),
  s("a Task that needs another is not shown to one who cannot see it", "REFERENCES 4", ["ada"], [
    give("alice", "One", "k1"), say("alice", D("ada"), "And between us:", "m1"), give("alice", "Two", "k2", { from: "$m1", needs: ["$k1"] }), { op: "links", by: "alice", of: K("$k1"), tasks: ["$k2"] }, { op: "links", by: "bob", of: K("$k1"), tasks: [] }], TWO),
  s("a Task for a Doc is seen by those who see the Doc, and listed there", "REFERENCES 4", ["ada", "bo"], [
    make("alice", "One.", { in: D("ada") }), give("alice", "Do one", "k1", { for: "$d1" }), { op: "task", by: "alice", task: "$k1", stands: { for: "$d1" } }, { op: "task", by: "bob", task: "$k1", ...no }, { op: "assign", by: "alice", task: "$k1", to: "bo", ...no },
    { op: "links", by: "alice", of: d1, tasks: ["$k1"] }, holds("One.", 1), { op: "finish", by: "alice", task: "$k1", text: "It is done." }, { op: "read", by: "alice", in: TALK, shows: [] }], TWO),
  s("a line of a Doc that becomes a Task gets its name", "REFERENCES 4", ["ada"], [
    make("alice", "- fix the importer\n- sing"), give("alice", "Importer", "k1", { for: "$d1", line: "the importer", assignee: "ada" }), nameOf(K("$k1"), "K"), look("alice", { in_line: ["fix the importer", "{{K}}"], stands: { version: 2 } }),
    named("alice", K("$k1"), [d1]), { op: "links", by: "alice", of: d1, tasks: ["$k1"] }, wakes(turn("ada", K("$k1"), 0, "task"))]),
  s("a line that gets the name of a Task is then by whoever made the Task", "REFERENCES 4", ["ada", "bo"], [
    ...busy(), ...busy("bo", "t2"), make("$t1", "- one\n- two"), give("$t2", "Do it", "k1", { for: "$d1", line: "one" }), end("$t1"), end("$t2"), wakes(),
    comment("alice", "one", "Who?", "c1"), wakes(turn("bo", TALK, 0, "mention", ["$c1"])), comment("alice", "two", "And here?", "c2"), wakes(turn("ada", TALK, 0, "mention", ["$c2"]))]),
  s("an unread comment on the line holds the Task back, and once shown no longer", "REFERENCES 4", ["ada"], [
    ...busy(), make("$t1", "- one\n- two"), comment("alice", "one", "Not yet.", "c1"), give("$t1", "Do it", undefined, { for: "$d1", line: "one", ...no }), holds("- one\n- two", 1), { op: "links", by: "alice", of: d1, tasks: [] },
    give("$t1", "Do it", "k1", { for: "$d1", line: "one" }), nameOf(K("$k1"), "K"), look("alice", { in_line: ["one", "{{K}}"], stands: { version: 2 } })]),
  s("no Task is made from a line that is not there once, or in code", "REFERENCES 4", ["ada"], [
    make("alice", "- one\n- two\n- two\n\n```\nthree\n```\n"), give("alice", "Four", undefined, { for: "$d1", line: "four", ...no }), give("alice", "Two", undefined, { for: "$d1", line: "two", ...no }), give("alice", "Three", undefined, { for: "$d1", line: "three", ...no }),
    { op: "links", by: "alice", of: d1, tasks: [] }, look("alice", { stands: { version: 1 } }), settle("alice"), give("alice", "One", undefined, { for: "$d1", line: "one", ...no }), { op: "links", by: "alice", of: d1, tasks: [] }]),
],
};
