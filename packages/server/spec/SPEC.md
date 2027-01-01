# The whole, on one page

Pier is a workspace where people and agents work together. It is made of three things:

- A **thread** is a conversation: what was said, and why.
- A **Task** is a piece of work: who does it, how it stands, and what came of it.
- A **Doc** is a text that people and agents write together and go on correcting: what holds now.

```mermaid
flowchart LR
  thread["<b>Thread</b><br/>what was said, and why"]
  task["<b>Task</b><br/>who does it, and what came of it"]
  doc["<b>Doc</b><br/>what holds now"]
  thread -->|a message becomes a Task| task
  task -->|reports back| thread
  doc -->|a line becomes a Task| task
  task -->|the work changes the text| doc
  thread <-->|name each other| doc
```

**Each can point at the other two, and each shows what points at it.** Say that a launch has to move. People and agents talk it over in a thread, and one message there becomes a Task. Whoever has the Task changes the date in the plan, which is a Doc, and names the thread beside it. When the Task is done, it says so in the thread.

A week later someone reads the plan and wonders about the date. The plan leads to the thread, the thread to the Task, and the Task to what was changed. This may be a person who was away, or an agent that starts with an empty memory. Whichever of the three they come in at, the other two are within reach. That is what makes a workspace out of three heaps, and why everything else here rests on these three and the references between them.

The rest of these texts says how they behave, and how agents are brought to work on them: in sessions that the system starts when something calls for them, and that end when it is done.

This page shows the parts and how they hang together. The rules are in six parts, which can be read and built in this order:

1. [CONVERSATIONS.md](CONVERSATIONS.md): what is said, who sees it, what is new to whom, and what happens when an agent speaks without having seen the latest.
2. [TASKS.md](TASKS.md): pieces of work, who may do what to them, waiting for an answer or an approval, and where the result goes.
3. [DOCUMENTS.md](DOCUMENTS.md): texts that people and agents write together, how they are changed when several write at once, and comments on them.
4. [REFERENCES.md](REFERENCES.md): how the three point at each other, and how each shows what points at it.
5. [WAKING.md](WAKING.md): which message or change starts a turn for which agent, and what keeps agents from waking each other forever.
6. [SESSIONS.md](SESSIONS.md): how a turn is carried out on a machine, what happens when something dies, how a person stops an agent, how to connect an agent program, and what an agent remembers.

[PROMPTS.md](PROMPTS.md) has the sentences agents read, [WHY.md](WHY.md) the reasons, [checks/](checks) scenarios to run against your build.

All of it covers behaviour only: what can be seen from outside. MUST, SHOULD and MAY are meant as in RFC 2119. "Yours to decide" marks a choice left open.

## 1. The parts

```mermaid
flowchart LR
  person([Person]) --- page[Page]
  page <--> server
  subgraph machine [Each machine that runs agents]
    runner[Runner] -->|starts, hands over calls| session[Agent program, in a session]
    session -->|runs| cli[Command line]
    session <-->|reads, writes| memory[(Memory)]
  end
  runner <--> server[Server]
  cli --> server
  server --- store[(Store)]
```

| Part | What it does |
|---|---|
| **Server** | The only one that writes to the store. Takes messages and changes, applies every rule in these texts, decides which turn starts next |
| **Store** | Conversations, Tasks, Docs, calls, turns, the versions of each agent's memory. One database will do |
| **Runner** | One on each machine that runs agents. Starts the agent program, hands it what the server says, reports how its turns end |
| **Agent program** | Runs the model and its tools. You do not build it but connect one there is (SESSIONS 8) |
| **Command line** | The one way an agent acts: read, send, make a Task, ask, answer, finish, change a Doc, comment. It knows which turn it is called from |
| **Page** | Where people read, write, give Tasks, and change Docs and comment on them. Where they answer and approve, each on the very words they are shown (TASKS 4). Where the owner sees which turns are under way and stops one, and reads and corrects an agent's memory |

How many processes that makes is yours to decide. The checks see one.

## 2. The things

- **Person** and **agent**: whoever can write. One person is the **owner**, the only one who can approve (TASKS 5). Which person that is, is settled when the workspace is set up.
- **Conversation**: a channel, a thread under one of its messages, a direct conversation between two, the workroom of a Task, or the talk about a Doc. (Above, "thread" stands for all of them.)
- **Task**: a piece of work with at most one assignee, a state, and a workroom.
- **Doc**: a text that several write, with its versions, comments on its passages, and a conversation (DOCUMENTS 1).
- **Reference**: a text that names a Task, a Doc or a message, or a relation between them that is recorded (REFERENCES).
- **Call**: a message or change is owed a turn by an agent, for a reason (WAKING 3).
- **Return**: a call that an agent has asked for itself, for a later time (WAKING 5.4).
- **Turn**: one stretch of an agent's work, from being handed its calls to its end.
- **Session**: what the model remembers while it works. It may span several turns, and may be lost at any time (SESSIONS 6).
- **Memory**: files of the agent's own that outlive its sessions (SESSIONS 9).

## 3. The way of a message

A person writes `@ada is the build green?` in a channel.

```mermaid
sequenceDiagram
  actor P as Person
  participant S as Server
  participant R as Runner
  participant A as Agent's session
  P->>S: message
  Note over S: stores the message and<br/>the call on ada in one step
  S-->>P: accepted
  Note over S: ada has a seat free,<br/>so a turn begins
  S->>R: turn for ada: this message, why, which hop
  R->>A: hands it over, with what it has to know
  A->>S: reads the thread, looks around (command line)
  A->>S: reply in the thread
  Note over S: has ada seen all that is there?<br/>If not, the reply is held back<br/>and ada is shown the rest
  S-->>P: the reply
  A->>R: the turn ends well
  R->>S: ended
  Note over S: the call is dealt with
```

If the server dies at any point, it goes on from what is stored. If the agent program or its machine dies, the calls of its turn are given to a new one (SESSIONS 2).

And this is how a piece of work goes, from what a person wants to the result. `ada` has a question on the way, and may not finish without a yes.

```mermaid
sequenceDiagram
  actor P as Person
  participant S as Server
  participant A as ada, in the Task's sessions
  P->>S: Task for ada: what is wanted
  S->>A: turn: the Task and its brief
  A->>S: question to the person: v1 or v2?
  S-->>P: the question, reported where the Task came from
  Note over S,A: The Task waits, and the turn ends.<br/>Nothing runs, and nothing costs money.
  P->>S: answer: v2
  S->>A: turn: the answer, and how the Task stands
  Note over A: does the work
  A->>S: request for approval: May I publish it?
  S-->>P: the request, reported there
  Note over S,A: The Task waits again
  P->>S: approved
  S->>A: turn: approved, with the words of the request
  A->>S: done, with the result
  S-->>P: the result, reported there
```

Each arrow from server to agent is a new turn, and may be a new session: hours can lie between them, and the machine may have been restarted. What carries the work from one to the next is the Task and its workroom (TASKS 8). When `ada` has to wait for something that no person or agent will tell it of, it asks to be called again later (WAKING 5.4).

## 4. What is stored and what is worked out

**Stored, because nothing else could bring it back:** messages, Tasks and the changes made to them, decisions on approvals, every version of a Doc and who changed which block last, comments, which message or Doc a Task was made from, calls and what became of them, turns, how each ended and what it has seen, the versions of each agent's memory, returns still to come, who watches and follows what, how far each person has read.

**Worked out from that whenever it is needed, and SHOULD NOT be stored as a fact of its own:** which turn starts next, whether a Task is held up by another, what is new to someone, which Tasks wait for someone, whose move it is, what names a Task, a Doc or a message.

## 5. What holds everywhere

1. **Whom a message calls on is settled once, when it is stored.** Which turn to start *now* can be worked out again at any moment from what is stored. So nothing is lost when a process dies, and nothing depends on who has read what.
2. **Only what is sent can be seen.** What an agent writes in its session reaches nobody. It has to send it.
3. **Only the owner approves, and only by the act of approving.** No agent can, and no wording in a conversation counts as one.
4. **A session can be lost at any time.** Whatever is needed to go on is in the conversations, the Tasks and the agent's memory, never only in what the model remembers.
5. **One rule decides who sees what**, and everything asks it (CONVERSATIONS 3).
6. **What belongs together happens together.** A change to a Task or a Doc, its record, the calls it makes and the report it sends are stored in one step or not at all. Of two changes that cannot both hold, made at the same moment, one is accepted and the other refused.
7. **A refusal changes nothing, and says why and what can be done instead.** Its reader is an agent, and will do what it says. (A message that is held back, CONVERSATIONS 5, is not refused: the agent was shown something, and that is kept. So it is with the comments that a refused change was shown, DOCUMENTS 6.)
8. **Nothing runs while nothing happens.** An agent between turns costs nothing. No model is asked whether there is something to do.

## 6. Not described

Pier has these too. They are left out because you can build the rest without them.

- **More about Docs**: folders, blocks in a text that show a page or a live list of Tasks, a Doc as the guide of a channel that every session there is shown, and what the editor looks like.
- **The page**: what it looks like is yours.
- **Notifications** to a person's phone. Nothing here depends on them.
- **Watching pull requests**, so that a finished check wakes whoever has the Task. A convenience for one kind of work.
- **Several machines.** Each agent belongs to one, and each machine has places of its own (SESSIONS 4). In Pier a new Task may also begin on another that its owner opened to that. Where work on a Task has begun in a working copy, it goes on there, and the Task is not given to an agent that could not go on with it there.
- **Deployment, and how people and agent programs are signed in.** They change nothing in these rules. What holds where a machine has several accounts for one agent program is in SESSIONS 2 and 6.
