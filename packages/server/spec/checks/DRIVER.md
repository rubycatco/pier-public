# The driver

The checks do not know your API. They talk to a small program you write, the **driver**, which turns their requests into calls on your implementation. Agents are made up: no model is asked anything, and no agent program is started. For the checks the driver stands in for the runner too.

```
node checks/run.mjs -- <command that starts your driver>
```

`--only <text>` runs the scenarios whose name contains the text, `--jobs <n>` that many at a time.

## How it talks

The driver reads one JSON object per line on stdin and answers each with one JSON object on one line of stdout, in order. Nothing else may go to stdout; stderr is free. Every answer has `"ok": true`, or `"ok": false` and an `"error"` text.

When a rule forbids what is asked, the answer is `{"ok": false, "refused": true, "error": "…"}`, and nothing has changed. What is not there is refused in the same way (CONVERSATIONS 3). Set `refused` only for these, never for a fault of the driver or a request it does not know: some scenarios expect a refusal.

Each scenario gets a new process and, in the environment variable `STATE_DIR`, a new empty directory. Some scenarios kill the process (`SIGKILL`) between two requests and start it again with the same `STATE_DIR`. Whatever was answered before must still hold. Keep everything you need in that directory. The checks never kill it in the middle of a request; WAKING 7 asks for more than they can test.

The requests of one scenario come one at a time, the next one after the answer.

## Names

People and agents go by handle, channels by name. `<id>` is a string of your choosing.

A **place** is one of `{"channel": "general"}`, `{"thread": "<id of the root message>"}`, `{"direct": "<handle of the other one>"}`, `{"task": "<id>"}`.

Whoever acts is given as `"by": "<handle of a person>"` or `"turn": "<id of a turn>"`. Agents act only in turns.

## Requests

`by` or `turn` says who acts. Where the table shows one of them, the other may stand instead, except for `ask`, `request` and `come_back`, which are always a turn's, and `new` and `waiting_for`, which are always a person's. `end`, `lose` and `forget` are what happens on the machine, and nobody's act. What stands in brackets may be left out; everything else is always there.

**Setting up**

| Request | Answer, besides `ok` |
|---|---|
| `{"op":"setup","people":["alice"],"agents":["ada","bo"],"channels":{"general":["ada","bo"]},["slots":1]}` Always first, once. The first of the people is the owner. People are members of every channel, agents of those that list them. All agents are on one machine. `slots`: how many turns in Tasks it runs at once (SESSIONS 4); without it, as many as there are. | |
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
| `{"op":"create_task","by":"alice","title":"…",["assignee":"ada"],["brief":"…"],["needs":["<task id>"]],["from":"<message id>"]}` | `id`, `not_woken` |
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

**Coming back later** (WAKING 5.4)

| Request | Answer, besides `ok` |
|---|---|
| `{"op":"come_back","turn":"<id>","minutes":60,"text":"…",["again":true]}` The turn asks for a return in so many minutes. `text` is what it is for. `again`: by a rule, every so many minutes, counted from now, until it is called off. No check asks for a rule shorter than an hour. | `id` of the return |
| `{"op":"call_off","by":"alice","return":"<id>"}` | |
| `{"op":"pass","minutes":60}` So much time goes by, and nothing else happens: machines and turns stay as they are, and no turn starts before the next `wakes`. | |

So your implementation needs a clock that the driver can move. It stays moved when the process is killed. Everything else that depends on time, such as how long a turn may be silent, has to leave a turn under way alone: its machine has been heard of all the while.

**Turns**

| Request | Answer, besides `ok` |
|---|---|
| `{"op":"wakes"}` | `turns` |
| `{"op":"end","turn":"<id>","ok":true,["untaken":["<message id>"]]}` The machine says that the turn ended well; `false`: that it failed. `untaken`: messages the turn was handed after it had begun, and never took (SESSIONS 3). It has done nothing between being handed them and this. Those you hold for the next turn anyway need nothing. | |
| `{"op":"lose","which":"<turn id>"}` The machine came back without that turn (SESSIONS 3). The others go on. | |
| `{"op":"stop","by":"alice","which":"<turn id>",["untaken":["<message id>"]]}` Stops the turn (SESSIONS 5). `untaken`: as with `end`; the machine had not said yet that they were taken. | |
| `{"op":"forget","agent":"ada"}` The agent program has none of the agent's sessions any more. Comes only between its turns. Its memory is untouched. | |

`end` and `lose` can come for a turn that has ended already. Then nothing changes, and you may answer that it is refused.

**Memory** (SESSIONS 9)

| Request | Answer, besides `ok` |
|---|---|
| `{"op":"write_memory","by":"alice","agent":"ada","file":"main","text":"…"}` Replaces the whole file. `main` is the main file, whatever you call it; notes are given as `notes/<name>.md`. A turn of `ada` writes as its agent program would, straight into the agent's directory. | |
| `{"op":"read_memory","by":"alice","agent":"ada","file":"main"}` | `text`: the whole file. To a person also `versions`: `[{"by":"ada","text":"…"}, …]`, every version of that file, in any order |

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
- `ids` in the answer to `new` lists messages by id and reports by the id of their Task, those by others at least. Leave out events.

## `task`

```json
{"ok": true, "state": "waiting", "assignee": "ada", "held_up": false,
 "waits": {"for": "alice", "kind": "approval", "id": "q2", "text": "May I merge it?"},
 "result": null,
 "decisions": [{"approved": false, "by": "alice", "asked_by": "ada", "request": "May I merge it now?", "note": "After the release."}]}
```

- `state` is `open`, `waiting`, `done` or `canceled`. A finer state of yours counts as `open`.
- `held_up`: a Task it needs is not done (TASKS 6). Only that, not that it waits.
- `waits` is `null` unless it waits; its `kind` is `answer` or `approval`. Of several things asked, give any one: the checks look at it only when there is one. `assignee`, `result` and `note` are `null` when there is none.
- `decisions` has every approval and refusal in order.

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
- `messages` lists the ids of the messages that call on the agent and are given to the turn: only those that `send` answered with. Leave out what else the turn is shown, and texts that came with a change to a Task, such as a brief.
- The turn has then seen what it was given, briefs and texts of a reopening included (CONVERSATIONS 4).
- `session` is the id of the session the turn is in. The driver makes these ids up, as an agent program would. The same id means that the model still has before it what earlier turns with that id were given and did. A driver that begins a new session for every turn is right as well (SESSIONS 6).
- `input` is the whole text the agent program would be handed, letter by letter: memory, how the Task stands, why it was woken, the messages. Not the standing instructions. The checks look for words in it that a person or an agent wrote, without regard to case, and never for your own.
- Every turn is reported once. A turn goes on until `end`, `lose` or `stop`, also across a restart.
- If you hand a call into a turn under way, report that turn again, with the same `turn` and `session`, the `hop` it has now, and in `why`, `messages` and `input` only what is new. If you hold it for the next turn, that is fine too: the checks take both. A call with a higher hop has to be held (WAKING 7).
- Take any wait of yours before a failed turn is tried again as over.
- More turns than `slots` allows are not started. They come with a later `wakes`, when there is room.
