/**
 * The scenarios of SESSIONS.md; those of the other texts are in scenarios.ts and coreScenarios.ts.
 * DRIVER.md says what each step means.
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
const say = (by: string, to: Place, text: string, name?: string, extra: Extra = {}): Step => ({ op: "send", ...who(by), to, text, ...as(name), ...extra });
const wakes = (...turns: readonly Step[]): Step => ({ wakes: turns });
/** `extra` says what the turn's session and input have to be like. */
const turn = (agent: string, where: Place, hop: number, why: string | readonly string[], messages: readonly string[] = [], name?: string, extra: Extra = {}): Step => ({ agent, in: where, hop, why: [why].flat(), messages, ...as(name), ...extra });
const end = (t: string, ok = true, extra: Extra = {}): Step => ({ op: "end", turn: t, ok, ...extra });
/** The machine says so of a turn that is over for the system: taken or refused, it changes nothing. */
const endLate = (t: string, ok = true): Step => end(t, ok, { either: true });
const lose = (t: string): Step => ({ op: "lose", which: t });
const stop = (by: string, t: string, extra: Extra = {}): Step => ({ op: "stop", ...who(by), which: t, ...extra });
const forget = (agent: string): Step => ({ op: "forget", agent });
const give = (by: string, title: string, assignee: string, name: string, extra: Extra = {}): Step => ({ op: "create_task", ...who(by), title, assignee, ...extra, ...as(name) });
const assign = (by: string, task: string, to: string): Step => ({ op: "assign", ...who(by), task, to });
const finish = (by: string, task: string, text = "Done.", extra: Extra = {}): Step => ({ op: "finish", ...who(by), task, text, ...extra });
const stands = (task: string, how: Extra): Step => ({ op: "task", by: "alice", task, stands: how });
const pass = (minutes: number): Step => ({ op: "pass", minutes });
/** Which account the agent uses from now on; `next`: those it goes on to when that has nothing left. */
const choose = (by: string, agent: string, account: string, extra: Extra = {}): Step => ({ op: "choose_account", ...who(by), agent, account, ...extra });
/** What became of an account on the machine. */
const account = (name: string, now: "gone" | "back" | "another"): Step => ({ op: "account", account: name, now });
const TWO = { accounts: ["own", "team"] };
const THREE = { accounts: ["own", "team", "spare"] };
/** Replaces a file of the agent's memory: `main` is the main file. */
const write = (by: string, agent: string, file: string, text: string, extra: Extra = {}): Step => ({ op: "write_memory", ...who(by), agent, file, text, ...extra });
const recall = (by: string, agent: string, file: string, extra: Extra): Step => ({ op: "read_memory", ...who(by), agent, file, ...extra });
/** Whether the machine can reach the place where memory is stored. */
const memoryStore = (now: "away" | "back"): Step => ({ op: "memory_store", now });
const s = (name: string, spec: string, agents: readonly string[], steps: readonly Step[], extra: Pick<Scenario, "people" | "slots" | "accounts"> = {}): Scenario => ({
  name, spec, ...extra, agents, channels: { general: agents }, steps,
});

/** ada is at work in her direct conversation with alice. */
const busy = (name = "t1", text = "Something long.", id = "m0", extra: Extra = {}): Step[] => [say("alice", D("ada"), text, id), wakes(turn("ada", D("alice"), 0, "direct", [`$${id}`], name, extra))];
/** ada is at work on a Task of hers. */
const atWork = (task = "k1", name = "t1", title = "Fix the importer", extra: Extra = {}): Step[] => [give("alice", title, "ada", task), wakes(turn("ada", K(`$${task}`), 0, "task", [], name, extra))];

export const SESSION_SCENARIOS: Readonly<Record<string, readonly Scenario[]>> = {
"11-ends": [
  s("what a lost turn was given is given again, and the lost one can change nothing any more", "SESSIONS 2", ["ada"], [
    ...busy(), lose("$t1"), wakes(turn("ada", D("alice"), 0, "direct", ["$m0"], "t2")), endLate("$t1"), say("$t1", D("alice"), "From the turn that was lost.", undefined, no),
    say("$t2", D("alice"), "From the new one.", "m2"), end("$t2"), wakes(), { op: "read", by: "alice", in: D("ada"), shows: [{ kind: "message", by: "alice" }, { kind: "message", by: "ada", text: "From the new one.", id: "$m2" }] }]),
  s("a failure reported of a turn that was lost does not touch the one that took its place", "SESSIONS 2", ["ada"], [
    ...busy(), lose("$t1"), wakes(turn("ada", D("alice"), 0, "direct", ["$m0"], "t2")), endLate("$t1", false), say("$t2", D("alice"), "Still here.", "m2"), end("$t2"), endLate("$t1", false), wakes()]),
  s("a turn that failed can change nothing any more", "SESSIONS 2", ["ada"], [
    ...atWork(), end("$t1", false), finish("$t1", "$k1", "Done after all.", no), say("$t1", K("$k1"), "One more thing.", undefined, no), stands("$k1", { state: "open", result: null }), wakes(turn("ada", K("$k1"), 0, "task", [], "t2")), finish("$t2", "$k1", "Done."), stands("$k1", { state: "done" })]),
  s("a lost turn does not finish the Task that a new one has", "SESSIONS 2", ["ada"], [
    ...atWork(), lose("$t1"), finish("$t1", "$k1", "From the lost turn.", no), { op: "ask", turn: "$t1", task: "$k1", of: "alice", text: "v1 or v2?", ...no }, wakes(turn("ada", K("$k1"), 0, "task", [], "t2")), finish("$t1", "$k1", "From the lost turn.", no), stands("$k1", { state: "open", waits: null, result: null })]),
  s("a turn that is lost after its Task went to someone else starts nobody again", "SESSIONS 2", ["ada", "bo"], [
    ...atWork(), assign("alice", "$k1", "bo"), wakes(turn("bo", K("$k1"), 0, "task", [], "t2")), { ...lose("$t1"), either: true }, wakes(), end("$t2"), wakes()]),
  s("a turn that is lost keeps its hop when it is given again", "SESSIONS 2", ["ada", "bo"], [
    ...busy(), say("$t1", G, "@bo is it green?", "m1"), end("$t1"), wakes(turn("bo", G, 1, "mention", ["$m1"], "t2")), lose("$t2"), wakes(turn("bo", G, 1, "mention", ["$m1"], "t3")), end("$t3"), wakes()]),
  s("one turn that is lost leaves the others alone", "SESSIONS 2", ["ada", "bo"], [
    say("alice", G, "@ada @bo compare notes", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t1"), turn("bo", G, 0, "mention", ["$m1"], "t2")), lose("$t1"), say("$t2", D("ada"), "Which notes?", "m2"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t3")), end("$t2"), end("$t3"), wakes(turn("ada", D("bo"), 1, "direct", ["$m2"]))]),
  s("that a turn was lost survives the server's death", "SESSIONS 2", ["ada"], [
    ...busy(), crash, lose("$t1"), crash, say("$t1", D("alice"), "From the turn that was lost.", undefined, no), wakes(turn("ada", D("alice"), 0, "direct", ["$m0"], "t2")), crash, say("$t1", D("alice"), "And again.", undefined, no), end("$t2"), wakes()]),
  s("what came too late for a turn begins one of its own, once", "SESSIONS 3", ["ada"], [
    ...busy(), say("alice", D("ada"), "Wait, not that one!", "m1"), { any: true }, end("$t1", true, { untaken: ["$m1"] }), wakes(turn("ada", D("alice"), 0, "direct", ["$m1"], "t2")), end("$t2"), wakes()]),
],
"12-slots": [
  s("turns wait when the machine is full, and one place is kept for what is not a Task", "SESSIONS 4", ["ada", "bo", "cy"], [
    give("alice", "Fix the importer", "ada", "k1"), give("alice", "Fix the exporter", "bo", "k2"), wakes(turn("ada", K("$k1"), 0, "task", [], "t1")), wakes(),
    say("alice", G, "@cy is it green?", "m1"), wakes(turn("cy", G, 0, "mention", ["$m1"], "t2")), end("$t1"), wakes(turn("bo", K("$k2"), 0, "task", [], "t3")), end("$t2"), end("$t3"), wakes()], { slots: 1 }),
  s("whoever has waited longest goes first", "SESSIONS 4", ["ada", "bo", "cy", "dee"], [
    give("alice", "One", "ada", "k1"), say("alice", D("bo"), "Two.", "m1"), wakes(turn("ada", K("$k1"), 0, "task", [], "t1"), turn("bo", D("alice"), 0, "direct", ["$m1"], "t2")),
    say("alice", D("dee"), "Three.", "m3"), say("alice", D("cy"), "Four.", "m4"), wakes(), end("$t2"), wakes(turn("dee", D("alice"), 0, "direct", ["$m3"], "t3")), end("$t1"), wakes(turn("cy", D("alice"), 0, "direct", ["$m4"]))], { slots: 1 }),
  s("what waits for a place survives the server's death", "SESSIONS 4", ["ada", "bo"], [
    give("alice", "One", "ada", "k1"), wakes(turn("ada", K("$k1"), 0, "task", [], "t1")), give("alice", "Two", "bo", "k2"), wakes(), crash, wakes(), end("$t1"), crash, wakes(turn("bo", K("$k2"), 0, "task", [], "t2")), end("$t2"), wakes()], { slots: 1 }),
],
"13-stopping": [
  s("a turn that was stopped does not begin again, and what is said next wakes the agent", "SESSIONS 5", ["ada"], [
    ...busy(), stop("alice", "$t1"), wakes(), say("$t1", D("alice"), "One more thing.", undefined, no), endLate("$t1", false), wakes(), say("alice", D("ada"), "Do this instead.", "m1"), wakes(turn("ada", D("alice"), 0, "direct", ["$m1"], "t2")), end("$t2"), wakes()]),
  s("no agent stops a turn", "SESSIONS 5", ["ada", "bo"], [
    say("alice", G, "@ada @bo compare notes", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t1"), turn("bo", G, 0, "mention", ["$m1"], "t2")), stop("$t2", "$t1", no), say("$t1", D("alice"), "Still here.", "m2")]),
  s("a Task stays its assignee's when its turn is stopped", "SESSIONS 5", ["ada"], [
    ...atWork(), stop("alice", "$t1"), stands("$k1", { state: "open", assignee: "ada" }), finish("$t1", "$k1", "Done.", no), wakes(), say("alice", K("$k1"), "Go on, but leave v1 alone.", "m1"), wakes(turn("ada", K("$k1"), 0, "workroom", ["$m1"], "t2")), finish("$t2", "$k1"), stands("$k1", { state: "done" })]),
  s("what a stopped turn was not given yet still wakes the agent", "SESSIONS 5", ["ada"], [
    ...busy(), say("alice", G, "@ada is it green?", "m1"), wakes(), stop("alice", "$t1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t2")), end("$t2"), wakes()]),
  s("what was handed to a turn and not taken before it was stopped still wakes the agent", "SESSIONS 3", ["ada"], [
    ...busy(), say("alice", D("ada"), "Leave that and check the backups.", "m1"), { any: true }, stop("alice", "$t1", { untaken: ["$m1"] }), wakes(turn("ada", D("alice"), 0, "direct", ["$m1"], "t2")), end("$t2"), wakes()]),
  s("stopping the one that was asked leaves the question open", "SESSIONS 5", ["ada", "bo"], [
    ...atWork(), { op: "ask", turn: "$t1", task: "$k1", of: "bo", text: "v1 or v2?", as: "q1" }, end("$t1"), wakes(turn("bo", K("$k1"), 1, "question", [], "t2")), stop("alice", "$t2"), wakes(), stands("$k1", { state: "waiting", waits: { for: "bo", id: "$q1" } }),
    say("alice", D("bo"), "Please answer that one.", "m1"), wakes(turn("bo", D("alice"), 0, "direct", ["$m1"], "t3")), { op: "answer", turn: "$t3", task: "$k1", question: "$q1", text: "v2", either: true }]),
  s("stopping the former assignee takes nothing from the new one", "SESSIONS 5", ["ada", "bo"], [
    ...atWork(), assign("alice", "$k1", "bo"), { ...stop("alice", "$t1"), either: true }, wakes(turn("bo", K("$k1"), 0, "task", [], "t2")), end("$t2"), wakes()]),
  s("that a turn was stopped survives the server's death", "SESSIONS 5", ["ada"], [...busy(), stop("alice", "$t1"), crash, wakes(), say("$t1", D("alice"), "One more thing.", undefined, no), wakes()]),
],
"14-sessions": [
  s("a Task has a session of its own", "SESSIONS 6", ["ada"], [
    ...busy(), ...atWork("k1", "t2", "Fix the importer", { apart: ["$t1"] }), ...atWork("k2", "t3", "Fix the exporter", { apart: ["$t1", "$t2"] }), end("$t2"),
    say("alice", K("$k1"), "And empty files?", "m1"), wakes(turn("ada", K("$k1"), 0, "workroom", ["$m1"], "t4", { apart: ["$t1", "$t3"] }))]),
  s("what is said in a direct conversation is not in the session of another", "SESSIONS 6", ["ada"], [
    ...busy("t1", "Between us: the budget is gone."), end("$t1"), say("bob", D("ada"), "Morning.", "m1"), wakes(turn("ada", D("bob"), 0, "direct", ["$m1"], "t2", { apart: ["$t1"], lacks: ["the budget is gone"] })), end("$t2"),
    say("alice", G, "@ada what is new?", "m2"), wakes(turn("ada", G, 0, "mention", ["$m2"], "t3", { apart: ["$t1", "$t2"], lacks: ["the budget is gone"] }))], { people: ["alice", "bob"] }),
  s("an agent whose sessions are gone goes on in a new one", "SESSIONS 6", ["ada"], [
    ...atWork("k1", "t1", "Fix the importer"), end("$t1"), forget("ada"), say("alice", K("$k1"), "Please go on.", "m1"), wakes(turn("ada", K("$k1"), 0, "workroom", ["$m1"], "t2", { apart: ["$t1"], tells: ["Fix the importer", "Please go on."] })), end("$t2"), wakes()]),
  s("a turn is given what was said, by whom", "SESSIONS 7", ["ada"], [
    say("bob", G, "@ada is the build green?", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t1", { tells: ["is the build green?", "bob", "general"] }))], { people: ["alice", "bob"] }),
  s("what an agent saw in the workroom of a private Task is not in its other sessions", "SESSIONS 6", ["ada", "bo"], [
    say("bob", D("ada"), "The importer loses rows for the client Heron.", "m0"), wakes(turn("ada", D("bob"), 0, "direct", ["$m0"], "t1")), { op: "create_task", turn: "$t1", title: "Find the lost rows", assignee: "ada", from: "$m0", as: "k1" }, end("$t1"),
    wakes(turn("ada", K("$k1"), 1, "task", [], "t2")), end("$t2"), say("alice", G, "@ada what is new?", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t3", { apart: ["$t1", "$t2"], lacks: ["Heron"] }))], { people: ["alice", "bob"] }),
  s("a new session is told what was approved, in the words of the request", "SESSIONS 7", ["ada"], [
    ...atWork(), { op: "request", turn: "$t1", task: "$k1", text: "May I drop the table orders_old?", as: "q1" }, end("$t1"), forget("ada"), { op: "decide", by: "alice", task: "$k1", request: "$q1", approve: true, text: "Only after the backup." },
    wakes(turn("ada", K("$k1"), 0, "task", [], "t2", { apart: ["$t1"], tells: ["Fix the importer", "May I drop the table orders_old?", "Only after the backup."] }))]),
  s("a session hears what changed in its Task meanwhile, though the change woke nobody", "SESSIONS 7", ["ada"], [
    ...atWork(), end("$t1"), { op: "cancel", by: "alice", task: "$k1", text: "The importer is being replaced." }, wakes(), say("alice", K("$k1"), "How far did you get?", "m1"),
    wakes(turn("ada", K("$k1"), 0, "workroom", ["$m1"], "t2", { tells: ["The importer is being replaced.", "How far did you get?"] }))]),
  s("a new session is told what was declined, and why", "SESSIONS 7", ["ada"], [
    ...atWork(), { op: "request", turn: "$t1", task: "$k1", text: "May I drop the table orders_old?", as: "q1" }, end("$t1"), forget("ada"), { op: "decide", by: "alice", task: "$k1", request: "$q1", approve: false, text: "Not without a copy." },
    wakes(turn("ada", K("$k1"), 0, "task", [], "t2", { tells: ["May I drop the table orders_old?", "Not without a copy."] }))]),
],
"15-memory": [
  s("a new session is given the main file, and not the notes", "SESSIONS 9", ["ada"], [
    write("alice", "ada", "main", "- Deploys go from the main branch.\n- Hosts: see notes/hosts.md\n"), write("alice", "ada", "notes/hosts.md", "The staging host is called heron.\n"), wakes(),
    ...busy("t1", "Where do deploys go from?", "m0", { tells: ["Deploys go from the main branch."], lacks: ["heron"] }), recall("$t1", "ada", "notes/hosts.md", { holds: ["heron"] })]),
  s("what an agent wrote down is there when all its sessions are gone", "SESSIONS 9", ["ada"], [
    ...busy(), write("$t1", "ada", "main", "- alice wants no deploys on Fridays.\n"), end("$t1"), forget("ada"), crash, ...busy("t2", "Can we ship tomorrow?", "m1", { apart: ["$t1"], tells: ["alice wants no deploys on Fridays."] })]),
  s("a session that goes on is told once what the owner changed", "SESSIONS 9", ["ada"], [
    write("alice", "ada", "main", "- Reports are due on Monday.\n"), ...busy("t1", "One.", "m0", { tells: ["Reports are due on Monday."] }), end("$t1"), ...busy("t2", "Two.", "m1", { ifNew: { tells: ["Reports are due on Monday."] }, ifOn: { lacks: ["Reports are due on Monday."] } }), end("$t2"),
    write("alice", "ada", "main", "- Reports are due on Tuesday.\n"), ...busy("t3", "Three.", "m2", { tells: ["Reports are due on Tuesday."] }), end("$t3"), ...busy("t4", "Four.", "m3", { ifNew: { tells: ["Reports are due on Tuesday."] }, ifOn: { lacks: ["Reports are due on Tuesday."] } })]),
  s("each session is told of a change, whatever another was told", "SESSIONS 9", ["ada"], [
    ...busy(), end("$t1"), ...atWork("k1", "t2"), end("$t2"), write("alice", "ada", "main", "- The office is closed in August.\n"), ...busy("t3", "One.", "m1", { tells: ["The office is closed in August."] }), end("$t3"),
    say("alice", K("$k1"), "Go on.", "m2"), wakes(turn("ada", K("$k1"), 0, "workroom", ["$m2"], "t4", { tells: ["The office is closed in August."] }))]),
  s("a session is told what another of the same agent wrote", "SESSIONS 9", ["ada"], [
    ...busy(), end("$t1"), ...atWork("k1", "t2"), write("$t2", "ada", "main", "- The importer reads v1 and v2.\n"), end("$t2"), ...busy("t3", "What does the importer read?", "m1", { tells: ["The importer reads v1 and v2."] })]),
  s("a main file that is too long is not shown whole, and is still all there", "SESSIONS 9", ["ada"], [
    write("alice", "ada", "main", `- The first line is about herons.\n${"- One more line that nobody needs to see today, or on any other day.\n".repeat(6_000)}- The last line is about otters.\n`),
    ...busy("t1", "Morning.", "m0", { tells: ["The first line is about herons."], lacks: ["The last line is about otters."] }), recall("$t1", "ada", "main", { holds: ["about herons", "about otters"] })]),
  s("only the agent and the owner see its memory", "SESSIONS 9", ["ada", "bo"], [
    write("alice", "ada", "main", "- The budget is gone.\n"), say("alice", G, "@ada @bo compare notes", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t1", { tells: ["The budget is gone."] }), turn("bo", G, 0, "mention", ["$m1"], "t2", { lacks: ["The budget is gone."] })),
    recall("alice", "ada", "main", { holds: ["The budget is gone."] }), recall("$t1", "ada", "main", { holds: ["The budget is gone."] }), recall("$t2", "ada", "main", no), recall("bob", "ada", "main", no), write("bob", "ada", "main", "- Hello.\n", no),
    recall("alice", "ada", "main", { holds: ["The budget is gone."] })], { people: ["alice", "bob"] }),
  s("every version is kept, with who changed it", "SESSIONS 9", ["ada"], [
    ...busy(), write("$t1", "ada", "main", "- Deploys go out on Monday.\n"), end("$t1"), write("alice", "ada", "main", "- Deploys go out on Tuesday.\n"), crash,
    recall("alice", "ada", "main", { holds: ["Tuesday"], versions: [{ by: "ada", text: "Monday" }, { by: "alice", text: "Tuesday" }] })]),
  s("the owner's correction does not wipe out what the agent is writing", "SESSIONS 9", ["ada"], [
    ...busy(), write("$t1", "ada", "main", "- Deploys go out on Wednesday.\n"), write("alice", "ada", "main", "- Deploys go out on Tuesday.\n"), end("$t1"),
    recall("alice", "ada", "main", { holds: ["Deploys go out on"], versions: [{ by: "alice", text: "Tuesday" }, { by: "ada", text: "Wednesday" }] })]),
  s("what could not be stored as a turn ended is stored without another turn", "SESSIONS 9", ["ada"], [
    write("alice", "ada", "main", "- Reports are due on Monday.\n"), ...busy(), write("$t1", "ada", "main", "- Reports are due on Tuesday.\n"), memoryStore("away"), end("$t1"), memoryStore("back"),
    recall("alice", "ada", "main", { holds: ["Tuesday"], versions: [{ by: "alice", text: "Monday" }, { by: "ada", text: "Tuesday" }] })]),
  s("two changes made at the same time both stand", "SESSIONS 9", ["ada"], [
    write("alice", "ada", "main", "- Deploys go out on Monday.\n"), ...busy(), write("alice", "ada", "main", "- Deploys go out on Tuesday.\n"), write("$t1", "ada", "main", "- Deploys go out on Wednesday.\n"), end("$t1"),
    recall("alice", "ada", "main", { holds: ["Tuesday", "Wednesday"], versions: [{ text: "Monday" }, { by: "alice", text: "Tuesday" }, { by: "ada", text: "Wednesday" }] })]),
],
"19-accounts": [
  s("nothing begins on an account that ran out until the limit is over, whatever turns from before say", "SESSIONS 2", ["ada", "bo"], [
    say("alice", G, "@ada @bo compare notes", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t1"), turn("bo", G, 0, "mention", ["$m1"], "t2")), end("$t1", false, { limit: 60 }), end("$t2"),
    say("alice", D("bo"), "And the backups?", "m2"), wakes(), pass(90), wakes(turn("ada", G, 0, "mention", ["$m1"], "t3"), turn("bo", D("alice"), 0, "direct", ["$m2"], "t4"))]),
  s("the limit of one account holds up the agents on it, and nobody else", "SESSIONS 2", ["ada", "bo"], [
    choose("alice", "bo", "team"), say("alice", G, "@ada @bo compare notes", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t1", { account: "own" }), turn("bo", G, 0, "mention", ["$m1"], "t2", { account: "team" })),
    end("$t1", false, { limit: 60 }), end("$t2"), say("alice", D("bo"), "And the backups?", "m2"), wakes(turn("bo", D("alice"), 0, "direct", ["$m2"], "t3", { account: "team" })), end("$t3"), pass(90), wakes(turn("ada", G, 0, "mention", ["$m1"], "t4", { account: "own" }))], TWO),
  s("a turn whose account cannot be used waits for it, and uses no other", "SESSIONS 2", ["ada", "bo"], [
    choose("alice", "ada", "team"), account("team", "gone"), say("alice", G, "@ada @bo compare notes", "m1"), wakes(turn("bo", G, 0, "mention", ["$m1"], "t1", { account: "own" })), end("$t1"), wakes(),
    account("team", "back"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t2", { account: "team" })), end("$t2"), wakes()], TWO),
  s("an account that somebody else signed in to is not the one that was chosen", "SESSIONS 2", ["ada"], [
    choose("alice", "ada", "team"), ...busy("t1", "One.", "m0", { account: "team" }), end("$t1"), account("team", "another"), say("alice", D("ada"), "Two.", "m1"), wakes(),
    choose("alice", "ada", "team"), wakes(turn("ada", D("alice"), 0, "direct", ["$m1"], "t2", { account: "team", apart: ["$t1"] }))], TWO),
  s("a turn that did not begin, as nobody could say who is signed in to its account, is tried again however often", "SESSIONS 2", ["ada", "bo"], [
    choose("alice", "ada", "team"), say("alice", G, "@ada @bo compare notes", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t0", { account: "team" }), turn("bo", G, 0, "mention", ["$m1"], "b1", { account: "own" })), end("$b1"),
    ...[1, 2, 3, 4, 5, 6].flatMap((time) => [end(`$t${time - 1}`, false, { unconfirmed: true }), pass(5), wakes(turn("ada", G, 0, "mention", ["$m1"], `t${time}`, { account: "team" }))]), end("$t6"), wakes()], TWO),
  s("until the owner chooses, an agent uses the machine's own account, whoever is signed in to it", "SESSIONS 2", ["ada"], [
    ...busy("t1", "One.", "m0", { account: "own" }), end("$t1"), account("own", "another"), ...busy("t2", "Two.", "m1", { account: "own", apart: ["$t1"] }), end("$t2"),
    choose("alice", "ada", "own"), account("own", "another"), say("alice", D("ada"), "Three.", "m2"), wakes()], TWO),
  s("only the owner chooses which account an agent uses", "SESSIONS 2", ["ada"], [
    ...busy("t1", "One.", "m0", { account: "own" }), choose("bob", "ada", "team", no), choose("$t1", "ada", "team", no), end("$t1"), ...busy("t2", "Two.", "m1", { account: "own" })], { people: ["alice", "bob"], ...TWO }),
  s("a turn at work keeps its account, and what is said meanwhile is handed over once", "SESSIONS 2", ["ada"], [
    ...busy("t1", "Something long.", "m0", { account: "own" }), choose("alice", "ada", "team"), say("alice", D("ada"), "And the backups?", "m1"), { any: true }, say("$t1", D("alice"), "Nearly there."), end("$t1"), { drain: true }, { given: { agent: "ada", message: "$m1", times: 1 } },
    ...busy("t2", "What is next?", "m2", { account: "team", apart: ["$t1"] })], TWO),
  s("an agent begins a new session on another account, and again when it is back on the first", "SESSIONS 6", ["ada"], [
    ...busy("t1", "One.", "m0", { account: "own" }), end("$t1"), choose("alice", "ada", "team"), ...busy("t2", "Two.", "m1", { account: "team", apart: ["$t1"] }), end("$t2"),
    choose("alice", "ada", "own"), ...busy("t3", "Three.", "m2", { account: "own", apart: ["$t1", "$t2"] })], TWO),
  s("when an account runs out the agent goes on on the next of its order, and is back on the first once that has something left", "SESSIONS 2", ["ada"], [
    choose("alice", "ada", "team", { next: ["own"] }), ...busy("t1", "One.", "m0", { account: "team" }), end("$t1", false, { limit: 60 }), wakes(turn("ada", D("alice"), 0, "direct", ["$m0"], "t2", { account: "own", apart: ["$t1"] })), end("$t2"),
    ...busy("t3", "Two.", "m1", { account: "own" }), end("$t3"), wakes(), pass(90), ...busy("t4", "Three.", "m2", { account: "team", apart: ["$t1", "$t2", "$t3"] })], TWO),
  s("a turn at work stays on its account when the first of the order has something left again", "SESSIONS 2", ["ada"], [
    choose("alice", "ada", "team", { next: ["own"] }), ...busy("t1", "One.", "m0", { account: "team" }), end("$t1", false, { limit: 60 }), wakes(turn("ada", D("alice"), 0, "direct", ["$m0"], "t2", { account: "own" })),
    pass(90), say("alice", D("ada"), "And the backups?", "m1"), { any: true }, say("$t2", D("alice"), "Nearly there."), end("$t2"), { drain: true }, { given: { agent: "ada", message: "$m1", times: 1 } }, ...busy("t3", "What is next?", "m2", { account: "team", apart: ["$t2"] })], TWO),
  s("an account that cannot be used is passed over, and one outside the order is never used", "SESSIONS 2", ["ada"], [
    choose("alice", "ada", "team", { next: ["spare"] }), account("team", "gone"), ...busy("t1", "One.", "m0", { account: "spare" }), end("$t1", false, { limit: 60 }), wakes(),
    account("team", "back"), wakes(turn("ada", D("alice"), 0, "direct", ["$m0"], "t2", { account: "team", apart: ["$t1"] })), end("$t2"), wakes()], THREE),
  s("the limit of an account holds up those who have no other, and nobody else", "SESSIONS 2", ["ada", "bo"], [
    choose("alice", "ada", "team", { next: ["own"] }), choose("alice", "bo", "team"), say("alice", G, "@ada @bo compare notes", "m1"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t1", { account: "team" }), turn("bo", G, 0, "mention", ["$m1"], "t2", { account: "team" })),
    end("$t1", false, { limit: 60 }), end("$t2"), say("alice", D("bo"), "And the backups?", "m2"), wakes(turn("ada", G, 0, "mention", ["$m1"], "t3", { account: "own" })), end("$t3"), pass(90), wakes(turn("bo", D("alice"), 0, "direct", ["$m2"], "t4", { account: "team" }))], TWO),
],
};
