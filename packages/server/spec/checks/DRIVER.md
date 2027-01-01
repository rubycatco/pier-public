# The driver

The checks do not know your API. They talk to a small program you write, the **driver**, which turns their requests into calls on your implementation. Agents are made up: no model is asked anything, and no agent program is started. For the checks the driver stands in for the runner too.

```
node checks/run.mjs -- <command that starts your driver>
```

`--only <text>` runs the scenarios whose name contains the text, `--jobs <n>` that many at a time.

## How it talks

The driver reads one JSON object per line on stdin and answers each with one JSON object on one line of stdout, in order. Nothing else may go to stdout; stderr is free. Every answer has `"ok": true`, or `"ok": false` and an `"error"` text.

When a rule forbids what is asked, the answer is `{"ok": false, "refused": true, "error": "…"}`, and nothing has changed, except that comments may now count as read (DOCUMENTS 6). What is not there is refused in the same way (CONVERSATIONS 3). Set `refused` only for these, never for a fault of the driver or a request it does not know: some scenarios expect a refusal.

Each scenario gets a new process and, in the environment variable `STATE_DIR`, a new empty directory. Some scenarios kill the process (`SIGKILL`) between two requests and start it again with the same `STATE_DIR`. Whatever was answered before must still hold. Keep everything you need in that directory. The checks never kill it in the middle of a request; WAKING 7 asks for more than they can test.

The requests of one scenario come one at a time, the next one after the answer.

## Names

People and agents go by handle, channels by name. `<id>` is a string of your choosing.

A **place** is one of `{"channel": "general"}`, `{"thread": "<id of the root message>"}`, `{"direct": "<handle of the other one>"}`, `{"task": "<id>"}`, `{"doc": "<id>"}`. The last two are the workroom of the Task and the conversation of the Doc.

Whoever acts is given as `"by": "<handle of a person>"` or `"turn": "<id of a turn>"`. Agents act only in turns.

## Requests

`by` or `turn` says who acts. Where the table shows one of them, the other may stand instead, except for `ask`, `request`, `come_back` and `call_models`, which are always a turn's, and `new` and `waiting_for`, which are always a person's. `end`, `lose`, `forget` and `report` are what happens on the machine, and nobody's act. What stands in brackets may be left out; everything else is always there.

**Setting up**

| Request | Answer, besides `ok` |
|---|---|
| `{"op":"setup","people":["alice"],"agents":["ada","bo"],"channels":{"general":["ada","bo"]},["slots":1],["talks":2],["accounts":["own","team"]],["models":["north","south"]]}` Always first, once. The first of the people is the owner. People are members of every channel, agents of those that list them. All agents are on one machine. `slots`: how many turns in Tasks it runs at once (SESSIONS 4); without it, as many as there are. `talks`: how many seats an agent has for everything but its own Tasks (WAKING 7); without it, one. `accounts`: see below; without it there is one, which all agents use. `models`: see below; without it none can be called. | |
| `{"op":"watch","agent":"ada","channel":"general","on":true}` `false` stops it. | |
| `{"op":"follow","agent":"ada","thread":"<root id>","on":false}` `true` starts again. | |

**Conversations**

| Request | Answer, besides `ok` |
|---|---|
| `{"op":"send","by":"alice","to":<place>,"text":"…"}` An agent's message goes out as it stands (CONVERSATIONS 5). | `id`, `not_woken` |
| `{"op":"send","turn":"<id>","to":<place>,"text":"…","check":true}` It goes out unless there is something its turn has not seen. From a person, `check` changes nothing. | the same, or `held` |
| `{"op":"read","turn":"<id>","in":<place>,["newest":2]}` Reads everything there, or only the last so many entries. A person's read moves how far they have read (CONVERSATIONS 6). | `items` |
| `{"op":"new","by":"alice","in":<place>}` What is new to that person there. Changes nothing. | `ids` |

**Tasks**

| Request | Answer, besides `ok` |
|---|---|
| `{"op":"create_task","by":"alice","title":"…",["assignee":"ada"],["brief":"…"],["needs":["<task id>"]],["from":"<message id>"],["for":"<doc id>",["line":"…"]]}` `for`: the Doc it is for. `line`: text of the one line of that Doc it is made from (REFERENCES 4). | `id`, `not_woken` |
| `{"op":"assign","by":"alice","task":"<id>","to":"bo"}` Also how an agent takes a Task: `to` is itself. | `not_woken` |
| `{"op":"ask","turn":"<id>","task":"<id>","of":"bo","text":"…"}` `of` is a person or an agent. | `id` of the question, `not_woken` |
| `{"op":"request","turn":"<id>","task":"<id>","text":"…"}` Requests the owner's approval. | `id` of the request |
| `{"op":"answer","by":"alice","task":"<id>",["question":"<id>"],"text":"…"}` Without `question`, whoever answers, a person or a turn, has the one they are asked now before them. For the checks only: what you build for use has to say which one (TASKS 4). | `not_woken` |
| `{"op":"decide","by":"alice","task":"<id>","request":"<id>","approve":true,["text":"…"]}` `false` declines. `text` is the note. | `not_woken` |
| `{"op":"withdraw","by":"alice","task":"<id>"}` Takes back all that the Task asks. | `not_woken` |
| `{"op":"finish","turn":"<id>","task":"<id>","text":"…"}` The Task is done. | `not_woken` |
| `{"op":"cancel","by":"alice","task":"<id>","text":"…"}` | `not_woken` |
| `{"op":"reopen","by":"alice","task":"<id>","text":"…"}` | `not_woken` |
| `{"op":"drop_need","by":"alice","task":"<id>","need":"<task id>"}` | `not_woken` |
| `{"op":"task","by":"alice","task":"<id>"}` How the Task stands. | see below |
| `{"op":"waiting_for","by":"alice"}` The Tasks that wait for that person. | `tasks`: their ids |

**Docs** (DOCUMENTS)

| Request | Answer, besides `ok` |
|---|---|
| `{"op":"create_doc","by":"alice","title":"…","text":"…",["in":<place>]}` `in` is its home, a channel or a direct conversation. Without it the Doc is to have none, so everyone sees it, also when a turn makes it. | `id` |
| `{"op":"read_doc","by":"alice","doc":"<id>"}` The Doc with its comments. Whoever asks has then been shown all of them (DOCUMENTS 6). | see below |
| `{"op":"read_doc","by":"alice","doc":"<id>","version":1}` An earlier version. Asked by the owner only. | `text` |
| `{"op":"edit_doc","turn":"<id>","doc":"<id>","edits":[{"old":"…","new":"…"}],["reopen":true]}` A change by quoting (DOCUMENTS 2). `reopen`: also when the Doc is settled, which it then no longer is. | `version`: the number of the new one. `skipped`: the places in `edits`, from 0, of those that were not made |
| `{"op":"write_doc","by":"alice","doc":"<id>","base":1,"text":"…",["keep_others":true],["reopen":true]}` The whole text, written from version `base` (DOCUMENTS 3). `keep_others`: the agent leaves what others wrote. | `version` |
| `{"op":"settle_doc","by":"alice","doc":"<id>"}` | |
| `{"op":"comment","by":"alice","doc":"<id>",["on":"…"],["reply_to":"<comment id>"],"text":"…"}` About the passage `on`, or a reply, or with neither about the whole Doc. Never both. | `id`, `not_woken` |
| `{"op":"resolve","by":"alice","doc":"<id>","comment":"<id>"}` Resolves the comment thread that this comment began. | |

The id of a comment is that of its message: `read`, `new` and `wakes` give the same one, and `name` and `links` take it as a message. When a change is refused because of unread comments, the one who asked has been shown them.

**References** (REFERENCES)

| Request | Answer, besides `ok` |
|---|---|
| `{"op":"name","of":<thing>}` How a text names that thing. | `id`: the name, such as `T-42` |
| `{"op":"links","by":"alice","of":<thing>}` What points at it, as far as this reader can see. Never asked about a section. | `mentions`: the messages and Docs that name it, each once, in any order: `[{"message":"<id>"}, {"doc":"<id>"}]`. `count`: how many the reader is told there are. `tasks`: ids of Tasks. Of a message, those that came from it; of a Task, those that need it; of a Doc, those that are for it |

A **thing** is `{"task": "<id>"}`, `{"doc": "<id>"}`, `{"doc": "<id>", "section": "<its heading>"}` or `{"message": "<id>"}`. The checks put the names you give into messages, comments, briefs and Docs, some with other characters right before or after them.

**Coming back later** (WAKING 5.4)

| Request | Answer, besides `ok` |
|---|---|
| `{"op":"come_back","turn":"<id>","minutes":60,"text":"…",["again":true]}` The turn asks for a return in so many minutes. `text` is what it is for. `again`: by a rule, every so many minutes, counted from now, until it is called off. No check asks for a rule shorter than an hour. | `id` of the return |
| `{"op":"call_off","by":"alice","return":"<id>"}` | |
| `{"op":"pass","minutes":60}` So much time goes by, and nothing else happens: machines and turns stay as they are, and no turn starts before the next `wakes`. | |

So your implementation needs a clock that the driver can move. It stays moved when the process is killed. Everything else that depends on time, such as how long a turn may be silent, has to leave a turn under way alone: its machine has been heard of all the while.

**Calling models** (WAKING 5.4)

| Request | Answer, besides `ok` |
|---|---|
| `{"op":"call_models","turn":"<id>","models":["north","south"],"text":"…"}` The turn asks these models together to look at something. `text` is what they are asked. | `id` of the call |
| `{"op":"report","call":"<id>","model":"north",["text":"…"]}` The model has ended, and `text` is its report. Without it, the model failed. | |
| `{"op":"call_off","turn":"<id>","return":"<id of the call>"}` | |

These come only when `setup` had `models`: the names of those that can be called. The checks call them from the workroom of a Task or from a thread. The time that is set for them has to be longer than five minutes and shorter than a day. The `input` of the turn that gets the return has to hold the text of each report and the name of each model that did not report. `report` can come for a call that is over. Then nothing changes, and you may answer that it is refused. If agents cannot call models in yours, answer such a `setup` with `"ok": true` and `"unsupported": true`: that scenario is left out.

**Turns**

| Request | Answer, besides `ok` |
|---|---|
| `{"op":"wakes"}` | `turns` |
| `{"op":"end","turn":"<id>","ok":true,["limit":60],["unconfirmed":true],["untaken":["<message id>"]]}` The machine says that the turn ended well; `false`: that it failed, or, with `limit`, that it ran out: the agent program says that the limit is over in so many minutes (SESSIONS 2). With `unconfirmed` it did not even begin: when its session was to be opened, nobody could say who is signed in to its account. That comes only when `setup` had `accounts`. `untaken`: messages the turn was handed after it had begun, and never took (SESSIONS 3). It has done nothing between being handed them and this. Those you hold for the next turn anyway need nothing. | |
| `{"op":"lose","which":"<turn id>"}` The machine came back without that turn (SESSIONS 3). The others go on. | |
| `{"op":"stop","by":"alice","which":"<turn id>",["untaken":["<message id>"]]}` Stops the turn (SESSIONS 5). `untaken`: as with `end`; the machine had not said yet that they were taken. | |
| `{"op":"forget","agent":"ada"}` The agent program has none of the agent's sessions any more. Comes only between its turns. Its memory is untouched. | |

`end` and `lose` can come for a turn that has ended already. Then nothing changes, and you may answer that it is refused.

**Accounts** (SESSIONS 2)

| Request | Answer, besides `ok` |
|---|---|
| `{"op":"choose_account","by":"alice","agent":"ada","account":"team",["next":["own"]]}` Which account the agent uses from its next turn on. `next`: those it goes on to, in this order, while the ones before have nothing left or cannot be used. Without it, `account` is the only one. | |
| `{"op":"account","account":"team","now":"gone"}` What became of the account on the machine. `gone`: nobody is signed in to it, so it cannot be used. `back`: whoever was before is again. `another`: somebody else is. Nobody's act, like `end`. | |

These come only when `setup` had `accounts`: the names of the accounts that the machine has for the agent program. The first is the machine's own, which agents use until the owner chooses. If yours knows of one account alone, answer such a `setup` with `"ok": true` and `"unsupported": true`: that scenario is left out.

**Memory** (SESSIONS 9)

| Request | Answer, besides `ok` |
|---|---|
| `{"op":"write_memory","by":"alice","agent":"ada","file":"main","text":"…"}` Replaces the whole file. `main` is the main file, whatever you call it; notes are given as `notes/<name>.md`. A turn of `ada` writes as its agent program would, straight into the agent's directory. | |
| `{"op":"read_memory","by":"alice","agent":"ada","file":"main"}` | `text`: the whole file. To a person also `versions`: `[{"by":"ada","text":"…"}, …]`, every version of that file, in any order |
| `{"op":"memory_store","now":"away"}` The machine cannot reach the place where memory is stored: a turn may end meanwhile, and no one reads or corrects memory. `back`: it can again, and has done what it does when it is connected again. If the agents' files are that place themselves, there is nothing to do for either. | |

`not_woken` lists the handles of the agents the hop limit kept from being woken by this request. An empty list may be left out.

`held` lists what the turn had not seen: the id of each message, and for a report the id of its Task, though each report counts by itself. The answer is `"ok": true` with `held` and without `id`, and the message has not been stored.

## `read` and `new`

`items` lists the entries in the order of the conversation:

```json
{"ok": true, "items": [
  {"kind": "message", "id": "m3", "by": "alice", "text": "Is the build green?"},
  {"kind": "report", "task": "k1", "state": "waiting", "text": "v1 or v2?"},
  {"kind": "event", "by": "alice", "text": "answered: v2"}
]}
```

- A brief, and the text a Task is reopened with, are messages. The checks do not mind whether they come before or after the event of the same change.
- The `state` of a report is `created`, `waiting`, `done` or `canceled`. Its `text`, like that of an event, has to contain the words that were given with the change: the question, the answer, the request, the note, the result. What else it says is up to you. The event of a Task given to someone names them.
- A thread nobody has replied to yet has no items.
- `changed` stands on a message that carries versions of Docs (DOCUMENTS 8): `[{"doc": "<id>", "from": 1, "to": 3}]`, one entry for each stretch of versions that follow one another, in the order in which the Docs were made, then by version. `from` is the version before the first of them, 0 for a Doc that the turn has made. Leave `changed` out when there are none, or none that the reader may know of.
- A comment is a message here like any other.
- `ids` in the answer to `new` lists messages by id and reports by the id of their Task, those by others at least. Leave out events.

## `task`

```json
{"ok": true, "state": "waiting", "assignee": "ada", "held_up": false,
 "for": null,
 "waits": {"for": "alice", "kind": "approval", "id": "q2", "text": "May I merge it?"},
 "result": null,
 "decisions": [{"approved": false, "by": "alice", "asked_by": "ada", "request": "May I merge it now?", "note": "After the release."}]}
```

- `state` is `open`, `waiting`, `done` or `canceled`. A finer state of yours counts as `open`.
- `for`: the id of the Doc the Task is for, or `null`.
- `held_up`: a Task it needs is not done (TASKS 6). Only that, not that it waits.
- `waits` is `null` unless it waits; its `kind` is `answer` or `approval`. Of several things asked, give any one: the checks look at it only when there is one. `assignee`, `result` and `note` are `null` when there is none.
- `decisions` has every approval and refusal in order.

## `read_doc`

```json
{"ok": true, "text": "Ship in June.\n\nTell everyone.", "version": 2, "settled": false,
 "comments": [
   {"id": "m8", "by": "alice", "on": "Ship in May.", "text": "Too early.", "reply_to": null, "resolved": false, "changed_in": 2},
   {"id": "m9", "by": "ada", "on": null, "text": "June, then.", "reply_to": "m8", "resolved": false, "changed_in": null}
 ]}
```

- `text` is the whole text as it was written. The checks do not look at spaces and line breaks at its very end.
- `comments` lists all of them, in the order in which they were made.
- `on` is the passage as it was quoted, `null` for a reply and for a comment about the whole Doc.
- `reply_to` is the first comment of the thread. The checks reply to no other, and look at `resolved` and `changed_in` only there. `changed_in` is the version in which the passage went, `null` while it stands.

## `wakes`

Starts every turn that can start now, and answers with them:

```json
{"ok": true, "turns": [
  {"turn": "t7", "agent": "ada", "in": {"channel": "general"}, "hop": 0, "why": ["mention"], "messages": ["m3"],
   "session": "s2", "input": "…"}
]}
```

- **Nothing starts a turn except this request.** Between two of them, calls pile up.
- `in` is the place the turn belongs to. For a direct conversation it names the one who is not the agent.
- `why` lists the reasons of the calls the turn is given, each once, in any order.
- `messages` lists the ids of the messages that call on the agent and are given to the turn: only those that `send` or `comment` answered with. Leave out what else the turn is shown, and texts that came with a change to a Task, such as a brief.
- The turn has then seen what it was given, briefs and texts of a reopening included (CONVERSATIONS 4).
- `session` is the id of the session the turn is in. The driver makes these ids up, as an agent program would. The same id means that the model still has before it what earlier turns with that id were given and did. A driver that begins a new session for every turn is right as well (SESSIONS 6).
- `input` is the whole text the agent program would be handed, letter by letter: memory, how the Task stands, why it was woken, the messages. Not the standing instructions. The checks look for words in it that a person or an agent wrote, without regard to case, and never for your own.
- Every turn is reported once. A turn goes on until `end`, `lose` or `stop`, also across a restart.
- If you hand a call into a turn under way, report that turn again, with the same `turn` and `session`, the `hop` it has now, and in `why`, `messages` and `input` only what is new. If you hold it for the next turn, that is fine too: the checks take both. A call with a higher hop has to be held (WAKING 7).
- `account` is the account the turn uses, as your server has recorded it. Leave it out when `setup` had no `accounts`.
- Take any wait of yours before a failed turn is tried again as over. That for a limit is not one of these: only `pass` brings its end.
- More turns than `slots` allows are not started. They come with a later `wakes`, when there is room.
