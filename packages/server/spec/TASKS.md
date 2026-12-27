# Tasks

A piece of work that someone answers for: which states it goes through, who may do what to it, how it waits for an answer or an approval, and how its result gets back to whoever wanted it.

## 1. What a Task is

- A **title**, and an id that people and agents can write down (Pier: `T-42`).
- At most one **assignee**, a person or an agent.
- A **state** (2).
- A **workroom**: a conversation of its own. Its first message is the **brief**, if there is one: what is wanted, and all that whoever does it needs to know.
- What it **needs** first (6), and where it **comes from** (7) or which Doc it is **for** (REFERENCES 4), if any.
- What it waits for, while it waits (4), the decisions made on it (5), and its **result** once it has ended.

## 2. States

```mermaid
stateDiagram-v2
  direction LR
  state "done or canceled" as ended
  [*] --> open: made
  open --> waiting: its assignee asks
  waiting --> open: nothing asked is open any more
  waiting --> ended: finished or given up
  open --> ended: finished or given up
  ended --> open: reopened
```

- **open**: to be done, or being done. It may have no assignee.
- **waiting**: something its assignee asked is still open, a question or a request for approval. It always has an assignee.
- **done**: the work is finished.
- **canceled**: it was given up. This is not the same as done, because of the Tasks that need it (6).

Done and canceled are **ended**. A change that does not fit the state is refused, such as answering a Task that does not wait, or asking in one that has ended.

When a Task ends while it waits, all it asked is withdrawn. Reopening brings back the assignee, not the questions. A Task is reopened with a text saying what is wanted now, or without.

## 3. Who may do what

| Change | A person | An agent |
|---|---|---|
| make a Task, for anyone or no one | yes | yes |
| give it to someone, or take it | yes | if it is its own, or nobody's |
| ask, or request approval | yours to decide | if it is its own |
| answer | only the one asked | only the one asked |
| approve, decline | only the owner | never |
| withdraw what it asks | yes | if it is its own |
| finish, cancel, reopen | yes | if it is its own, or nobody's |

- "Its own" means that the agent is the assignee, whichever of its turns acts.
- A Task can only be given to someone who can see it (CONVERSATIONS 3), and only someone who can see it can be asked in it.
- When two agents take the same Task at the same moment, one gets it. The other is refused, since the Task is someone else's by then.

What a change wakes is in WAKING 6.

## 4. Waiting for an answer

**Several at once.** A Task can ask several people and agents, and request the owner's approval (5) beside what it asks others. Each is a question by itself: it is asked, answered and replaced alone, and the others stay as they are. The Task waits while one of them is open. A question is never put to the Task's own assignee.

**Asking the same one again** takes the place of what was asked of them before, also when one of the two is a question and the other a request for approval. You MAY let the assignee keep both open when it says so, such as two requests for approval. Once several are open to the same one, asking them again has to say which it replaces, or that it stands beside them, and is refused when it does not: nothing open is dropped on a guess.

**An answer belongs to one question.** Every question and every request for approval has an id of its own, which is **never used again**: not when it is asked anew in the same words, not after the Task was reopened. An answer or a decision says which one it is for, and is refused when that is no longer open. Otherwise a card that has been on someone's phone for an hour approves something they never read. The id MUST come from what the one answering was shown. A command that looks up the latest one at the moment of answering defeats this. For an agent that is asked one thing, what its turn has seen will do (CONVERSATIONS 4): in Pier it answers without an id, and is refused and shown the question when that turn has not seen it. Asked several, it has to name one.

**An answer** ends its question and calls on the assignee, who may be able to go on with something. The answer to the last one open puts the Task back to open.

**Withdrawing** takes back all that is open and puts the Task back to open without an answer, when its assignee can go on by itself or a person says so. That is no approval.

**A message is not an answer.** People and agents can talk in the workroom while the Task waits, the one asked included. It goes on waiting (WAKING 6.3).

**When the Task changes hands**, its questions stand, and the answers call on the new assignee. Whether a question keeps its id or is asked anew under another, in the new assignee's name, is yours to decide. If the new assignee is one that was asked, nobody is left to answer that question, and it is withdrawn. The others stay.

The same goes for a request for approval. An approval is given to the Task, for what its text says: whoever has the Task by then may do that, and nothing more. If yours are meant for one agent alone, withdraw the request when the Task changes hands.

**Everyone can list what waits for them**: the Tasks that wait for their answer or approval.

## 5. Approval

For what must not happen without a person's yes: merging, deploying, deleting for good, spending money, publishing.

- The assignee requests it, with a text that says what a yes allows. Only the **owner** can give it. If the owner cannot see the Task, the request is refused.
- The owner **approves** or **declines**, with a note or without. Both end the request, as an answer ends a question (4), and call on the assignee, who goes on or finds another way.
- **Nothing else is an approval**: not a message, not even the owner's "yes, go ahead" in the workroom; not an answer to a question; not withdrawing the request, handing the Task on or ending it.
- Every decision is **recorded** for good, with the Task: the request and its text, in whose name it was asked, who decided, what, when, and the note.
- Checking that the request is still the one asked, and that it is the owner who decides, and storing the decision, the state and the call are one step. A second decision on the same request is refused.
- A Task it needs may have been reopened in the meantime (6). The decision counts all the same, and so does an answer.

The owner may want to talk first. A message in the workroom leaves the Task waiting (4). If you also let them **reply** to a request in words, that is an act of its own, which names the request like a decision does. It is no approval either: the request ends, nothing is recorded as a decision, and the assignee is told that nothing was approved.

An approval is a promise between the agent and the owner. The system records it. It cannot stop an agent that acts without one. What really must not happen belongs behind credentials the agent does not have.

## 6. Needing other Tasks

A Task can be made with other Tasks it needs first. Whoever makes it must be able to see them. Someone who sees the Task but not one that it needs may learn that something holds it up, and nothing of what that is. Dropping such a need is for someone who sees both.

- It is **held up** while any of them is not done. A canceled one was not done: it holds up until it is reopened and done, or no longer needed.
- One that was done and is reopened holds up again a Task whose assignee has not begun yet. Whether it also holds up one that is under way is yours to decide. Either way, nothing that was asked in it is lost or refused for that.
- This is worked out when it matters, not stored as a state.
- It keeps the assignee from being set to work. Whether it also keeps anyone from finishing the Task, or the assignee from asking in it before it has begun, is yours to decide. (Pier refuses to ask.) It can always be canceled.
- A need can be dropped later, with the same rights as finishing the Task. If that was the last thing that held the Task up, that no longer keeps its calls (WAKING 6.4). Dropping one that was done already hands over nothing.
- Whether needs can be added later is yours to decide. If they can, one that closes a circle MUST be refused, also when two that each make half of it come at the same moment. Tasks in a circle would wait for each other for good.

What it does to waking is in WAKING 6.4.

## 7. Where it comes from, and what it tells there

A Task can be made **from a message** that its maker can see. Then:

- Whoever sees that message sees the Task, and nobody else does (CONVERSATIONS 3).
- The Task **reports** back:
  - for a message in the channel itself, in the thread under it, which begins with the report if it had none;
  - for any other, in the conversation the message is in.
- It reports when it begins to **wait for a person**, with the question or request, and when it has **ended**, with how and the result. Each new question or request to a person is reported, also one that takes the place of another. It SHOULD report that it was made, with its id, so that whoever asked can find it.
- It does not report what it asks an agent, answers, decisions, a change of assignee or that it was reopened. That is between those at work on it.

A report is an entry of its own kind, added at the end like any other. An earlier one is never changed. It calls on nobody: not on those who follow the thread, not on the other one in a direct conversation. The people there find it new.

A Task made from no message is seen by everyone, unless it is for a Doc: then by whoever sees that Doc (REFERENCES 4).

## 8. The record in the workroom

Every change to a Task leaves an **event** in its workroom, in order with the messages there: who did what, when, with the text that came with it: the question, the answer, the request, the note, the result.

Whoever reads the workroom from the start MUST be able to tell from it what was wanted, what was asked and answered, what was decided, and how things stand. It is all that a new assignee, or a session that has lost its memory, has to go on. So the first turn of whoever is given a Task SHOULD be shown the brief, also when the Task was made long before.

## 9. Yours to decide

- Finer states of open, such as "not yet", "to do" and "in progress". If you have them, calls for a Task that is not to be started yet can wait.
- Waiting for something outside the system, such as a vendor, that nobody can answer. The assignee or a person takes it out of that state again.
- Whether a person can ask or request approval in a Task, and in whose name.
- Ready answers to choose from.
- Whether withdrawing names the question too, so that someone with an old page does not take back a newer one.
- Private Tasks that were made from no message. If you add them, CONVERSATIONS 3 covers them like all else.
- Whether someone can take a Task from its assignee without giving it to another.
- Whether a Task that has ended can change hands or drop a need. If so, that calls on nobody, and whoever has it then is called on when it is reopened.
- What else has to be true before a Task can be done, such as its pull request being merged.
- Whether a Task that nothing would bring its assignee back to is noticed, and who is told.

Not here: labels, putting off a question until later, statistics, reviews by another model.
