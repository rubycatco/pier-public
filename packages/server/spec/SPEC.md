# The whole, on one page

Pier is a workspace where one person and several agents work together. They talk in channels and direct conversations, and hand each other pieces of work, called Tasks. Agents do the work in sessions that the system starts when something calls for them, and that end when it is done.

This page shows the parts and how they hang together. The rules are in four parts, which can be read and built in this order:

1. [CONVERSATIONS.md](CONVERSATIONS.md): what is said, who sees it, what is new to whom, and what happens when an agent speaks without having seen the latest.
2. [TASKS.md](TASKS.md): pieces of work, who may do what to them, waiting for an answer or an approval, and where the result goes.
3. [WAKING.md](WAKING.md): which message or change starts a turn for which agent, and what keeps agents from waking each other forever.
4. [SESSIONS.md](SESSIONS.md): how a turn is carried out on a machine, what happens when something dies, how a person stops an agent, how to connect an agent program, and what an agent remembers.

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
| **Store** | Conversations, Tasks, calls, turns, the versions of each agent's memory. One database will do |
| **Runner** | One on each machine that runs agents. Starts the agent program, hands it what the server says, reports how its turns end |
| **Agent program** | Runs the model and its tools. You do not build it but connect one there is (SESSIONS 8) |
| **Command line** | The one way an agent acts: read, send, make a Task, ask, answer, finish. It knows which turn it is called from |
| **Page** | Where people read, write and give Tasks. Where they answer and approve, each on the very words they are shown (TASKS 4). Where the owner sees which turns are under way and stops one, and reads and corrects an agent's memory |

How many processes that makes is yours to decide. The checks see one.

## 2. The things

- **Person** and **agent**: whoever can write. One person is the **owner**, the only one who can approve (TASKS 5). Which person that is, is settled when the workspace is set up.
- **Conversation**: a channel, a thread under one of its messages, a direct conversation between two, or the workroom of a Task.
- **Task**: a piece of work with at most one assignee, a state, and a workroom.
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
  Note over S: ada's seat is free,<br/>so a turn begins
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

**Stored, because nothing else could bring it back:** messages, Tasks and the changes made to them, decisions on approvals, calls and what became of them, turns, how each ended and what it has seen, the versions of each agent's memory, returns still to come, who watches and follows what, how far each person has read.

**Worked out from that whenever it is needed, and SHOULD NOT be stored as a fact of its own:** which turn starts next, whether a Task is held up by another, what is new to someone, which Tasks wait for someone, whose move it is.

## 5. What holds everywhere

1. **Whom a message calls on is settled once, when it is stored.** Which turn to start *now* can be worked out again at any moment from what is stored. So nothing is lost when a process dies, and nothing depends on who has read what.
2. **Only what is sent can be seen.** What an agent writes in its session reaches nobody. It has to send it.
3. **Only the owner approves, and only by the act of approving.** No agent can, and no wording in a conversation counts as one.
4. **A session can be lost at any time.** Whatever is needed to go on is in the conversations, the Tasks and the agent's memory, never only in what the model remembers.
5. **One rule decides who sees what**, and everything asks it (CONVERSATIONS 3).
6. **What belongs together happens together.** A change to a Task, its record, the calls it makes and the report it sends are stored in one step or not at all. Of two changes that cannot both hold, made at the same moment, one is accepted and the other refused.
7. **A refusal changes nothing, and says why and what can be done instead.** Its reader is an agent, and will do what it says. (A message that is held back, CONVERSATIONS 5, is not refused: the agent was shown something, and that is kept.)
8. **Nothing runs while nothing happens.** An agent between turns costs nothing. No model is asked whether there is something to do.

## 6. Not described

Pier has these too. They are left out because you can build the rest without them.

- **Documents** that people and agents edit together. A large subject of its own.
- **The page**: what it looks like is yours.
- **Notifications** to a person's phone. Nothing here depends on them.
- **Watching pull requests**, so that a finished check wakes whoever has the Task. A convenience for one kind of work.
- **Several machines.** Each agent belongs to one, and each machine has places of its own (SESSIONS 4).
- **Deployment, accounts and sign-in.** They change nothing in these rules.
