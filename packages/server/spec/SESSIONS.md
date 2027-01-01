# Sessions and memory

How a turn reaches an agent on some machine and how its end gets back, what happens when something dies on the way, how a person stops it, what a session is given when it begins and when it goes on, and what an agent keeps for good.

[WAKING.md](WAKING.md) says which turn an agent is owed. This part says how that turn is carried out.

## 1. Words

- **Agent program**: what runs the model and its tools, such as one of the coding agents with a command line. You do not build it, you connect it (8).
- **Runner**: your program on each machine that has agent programs. It starts them, hands them their input, and reports to the server.
- **Turn**: one stretch of an agent's work, from its input to the point where the agent program says that it is finished (WAKING 7).
- **Session**: what an agent program keeps of its exchange with the model, under an id of its own, so that a later turn can go on from there.
- **Memory**: files of the agent's own that outlive every session (9).

You need no more than these. (Pier also keeps the program running between the turns of a session, for an hour, to save starting it again, and calls that a Run. Starting it anew for every turn does as well.)

## 2. A turn on a machine

**It begins** when the server records it: with an id that is never used again, its seat and the calls it is given, in one step. Then the server tells the runner, which notes the id on disk before it starts anything, and keeps it until the server has confirmed the turn's end. A turn it has noted already it does not start again.

**While it is under way** the runner sends signs of life. One SHOULD mean that the agent program did something, not merely that the runner is there: a program that hangs would otherwise hold its seat for good. If the program cannot tell you, say that its process is alive, and end a turn that goes on beyond a longer limit of its own. A server that was away itself has heard of nobody: it SHOULD count the silence from when it is back.

**It ends once**, in one of five ways:

| It | when | and its calls are |
|---|---|---|
| **ended well** | the agent program says that it is finished | dealt with |
| **failed** | the program says so or breaks off, or nothing was heard of the turn for too long | given again, after a wait (WAKING 7) |
| **was lost** | the machine or the runner went down, and the turn with it | given again at once |
| **ran out** | the account that pays for the model has reached its limit | given again as soon as the agent has an account to go on with: another of its order, or this one when the limit is over |
| **was stopped** | the owner stopped it (5) | dealt with |

"Its calls" are those it was really given (3) and that are still its own, neither withdrawn nor passed on to someone else (WAKING 6). When a Task has gone from `ada` to `bo`, stopping `ada`'s turn takes nothing away from `bo`.

- **The first end that is recorded holds.** It, what becomes of the calls, and that the seat is free again are stored in one step. Whatever is reported of the turn afterwards changes nothing, "it ended well" included.
- **A turn that did not end well can change nothing any more**, in whichever of the four ways it ended. Its program may still be at work, on a machine that cannot be reached, and know nothing of it. So every change a turn wants to make MUST be refused when the turn has ended so, and that has to be looked at in the same step that stores the change. Otherwise two turns do the same work, and the one that was given up speaks last.
- The refusal tells the agent to stop. A runner that hears that a turn of its has ended so ends the program, with everything the program started, but for a command that the runner was asked to keep going (WAKING 5.4). It SHOULD have done so before the next turn in that seat begins on the machine: what is left over could still change files there.

**What counts as a failure.** Only what may be the turn's own fault counts toward giving up (WAKING 7): that it failed, or that nothing was heard of it for too long. A message that makes the program hang every time would otherwise be tried forever. A turn that was lost or ran out does not count. Otherwise one restart of a machine, or one evening without usage left, gives up on everything that was going on.

**Running out** concerns the account, not the turn. No turn that would use the account SHOULD begin until the limit is over or, when nobody can say when that is, until a wait is over that grows each time. People are told, once. A turn that ends well says that the limit is over only if it began after that wait: one that began before knows nothing of the limit.

A machine MAY have several accounts for the same agent program. Then the owner, and nobody else, chooses which ones an agent uses, and in what order. Until they do, it is the machine's own, whoever is signed in to it.

- A turn uses one account from its beginning to its end, and the server records which.
- Each turn begins on the first account in the order that can be used and has something left. That is looked for from the first again each time, and only when a turn begins.
- The limit of one account holds up the agents that have no other, and nobody else.
- A turn with no account that can be used waits, and people can see for what (4). It MUST NOT use any other account of the machine: someone else may be paying for it. The owner chooses an account together with whoever is signed in to it. When that is somebody else later, it is another account, whatever it is called, and cannot be used until the owner chooses it.
- Who is signed in to the account that was chosen is looked at once more right before a session is opened on it, to begin it or to go on with it. (A program that still runs from the turn before has its session open, and need not be looked at again.) When nobody can say just then, as on a machine that is too busy to answer, the session MUST NOT be opened. The turn is tried again after a short wait, in the session it was to go on with if that can still be gone on with (6), and holds no place meanwhile (4). That is no failure, however often it happens.

## 3. When something goes away

**Ends must arrive.** The runner keeps the report that a turn has ended until the server has confirmed it, and sends it again, at the latest when they connect again. The server confirms when it has stored the end, not when it has received it. Hearing it twice changes nothing.

**When the runner connects again**, it first reports the turns that ended in the meantime, and then, of the turns it has noted, which ones are at work and which are gone. Only after that does the server judge:

| The turn is | then |
|---|---|
| under way for both | it goes on |
| under way for the server, and the runner has not noted it | it never arrived, and is sent again under the same id |
| under way for the server, and the runner has noted it, but nothing is at work on it | it was lost |
| ended for the server, and the runner still has it | the runner ends it |

In any other order, a turn that ended well while the connection was down is taken for lost and done twice.

**While the server is away**, turns go on. A command of the agent that does not reach it fails, and says which it is: nothing was stored, or nobody knows. In the second case the agent can send a message or make a Task again with the same key (CONVERSATIONS 2), which the command has to tell it. Anything else it has to look up before it does it again: a second request for approval takes the place of the first, and the owner's yes to the first is refused.

**When the runner is restarted**, its turns either live on and are taken over, or they are lost. Which is yours to decide. If they are lost, the runner ends what is left of them before it says that it has none.

**Input handed into a turn under way** (WAKING 7) can cross its end. A person writes "Wait, not that one!" as the agent finishes, and the program ends the turn without having seen it. The calls a turn begins with are its own from the start. But what you hand in later counts as given only when the runner has confirmed that the program took it. Until then the turn has not seen it (CONVERSATIONS 4), and SHOULD keep its hop. When the turn ends, however it ends, what was not taken is still owed, and begins a turn of its own, once.

If your agent program cannot tell you what it took, hold messages for the next turn. That is always right, and the least work.

## 4. When the machine is full

Agent programs share a machine, and often an account, so a machine SHOULD run only so many turns at once. When it is full, turns wait. Nothing is lost by that and nothing else changes.

- The setting is how many turns of agents in their own Tasks may be under way at once on a machine. In all there may be **one more**. So however many Tasks there are, a person can reach an agent. (Pier's choice; the checks expect it.)
- When a place is free, each seat says which turn it would begin (WAKING 7). Of those that may have the place, the one whose oldest call has waited longest gets it.
- People SHOULD be able to see what waits, and for what.

## 5. Stopping

A person has to be able to stop an agent at work, without looking for a process on some machine.

- The **owner** stops a turn, with one act. No agent can. Whether other people can is yours to decide.
- The turn has ended as soon as that is recorded, whether or not its machine can be reached. The rest is up to the runner (2).
- **The calls it was given are dealt with.** Otherwise the same turn would begin again within seconds.
- Calls it was not given yet are left as they are, and start a turn as usual. Stopping a turn does not silence the agent.
- Nothing else changes. A Task stays its assignee's and in its state. A question the turn was given is still open. Whatever is said or done next wakes the agent as always, which is also how work is taken up again.

## 6. Sessions

**A session is a cache.** It saves the agent from reading everything again, no more. Everything here MUST work when every turn begins a new one. That is slower and costs more, so a turn SHOULD go on with the last session of its kind when there is one.

- Each Task that an agent is the assignee of has sessions of its own, used for nothing else. (An agent that is asked in someone else's Task is there in a seat for everything else, WAKING 7, not with the assignee's session.)
- Two conversations MAY share a session only if the same people and agents can see both. So each **direct conversation** has sessions of its own, and so has a workroom that not everybody sees, also when the agent is only asked there. The system MUST NOT carry what was said in private to where others are. (What the agent writes into its memory is another matter, 9.)
- How the rest is divided is yours to decide. In Pier every conversation has its own.
- No session ever has two turns at once.
- A session belongs to the account it was begun on. When the agent uses another one now, or somebody else has signed in there, its next turn begins a new session, also when the agent is back on an account it had before: the old session has not seen what happened since. Between two accounts of the agent's order the new session MAY begin with a copy of all that was said in the last one, and is then given what a session that goes on is given (7). It MUST have an id of its own, and the old id MUST NOT be used to go on on the other account. What was said may still name it. Without a copy it is a new session like any other. That none could be made is no failure.
- A session belongs to its agent program, too. An agent that uses another one now begins a new session. With another model of the same program it MAY go on with the one it has.
- **When the session is gone**, and that is certain before the agent program has taken the input, the runner begins a new one in the same turn, with all that a new session is given (7). This is no failure. When it is not certain, the program may have begun to work, and the turn has failed.

**Another model for one Task.** A Task MAY be written with another model than its assignee uses elsewhere: chosen by whoever makes it, and later changed by the assignee or the owner, and nobody else. Only the model changes. The assignee, what the Task asks, what was decided and its working copy stay as they are. (The checks do not try this.)

- A model that the machine the Task is worked on does not have is refused when it is chosen, and so is going back to the assignee's own where that one does not have it. A turn that is about to start on a machine counts as work there, since it leaves its work there. Otherwise the Task waits for good, and nobody knows why.
- When it is changed while a turn is under way there, that turn goes on to its end, and the next one begins with the other model only then. Two never work on one Task at once (WAKING 7).
- **The change calls on the assignee** with `task`, also when its own turn there made it. Otherwise a turn that hands the work over ends, and nobody goes on.
- From the change on, the turn that is still under way **deals with nothing** in the workroom, whatever it reads, replies or ends with. All that calls on the assignee there is given to the next one, which has seen none of it.
- Nothing more is handed into it, but for what a person writes in the workroom and what the assignee passes on from elsewhere (WAKING 6.2): "do not publish yet" is of no use to the next turn alone. That one is given it as well.
- A next turn in a new session SHOULD also be given what the assignee itself wrote in the workroom since the change: whoever hands over writes there what the next one has to know. When the model is changed again before that, it is what was written since the first of those changes.
- What can be chosen and where the next turn begins MUST go by the same rule, for the assignee's own model too. Of several machines the Task may begin on, only those that have the model count. Else a choice is taken on the strength of one machine, and the turn begins on another.
- When the assignee has several accounts (2), only those that have the model count for the Task. If none of these can be used now, the Task waits for one, though another account has something left.
- An agent MAY have written down in its memory that a person let it do some one thing. That person had the model in mind they knew it with. With another agent program, such a note SHOULD NOT count, and the turn is told so (PROMPTS 8): only what is written in the Task does.

## 7. What a turn is given

| | New session | Session that goes on |
|---|---|---|
| Standing instructions (PROMPTS 1) | yes | again, if the program needs them each time |
| Memory (9, PROMPTS 11) | the main file | what others have changed in it since |
| In a workroom: how the Task stands (PROMPTS 8) | yes | that, or everything that has changed in it since |
| Why it was woken, and the hop (PROMPTS 2) | yes | yes |
| Its calls: the messages and changes | yes | yes |

**A new session MUST be able to go on from what it is given.** What is not in there, it says where to read:

- Each message comes with who wrote it, when, in which conversation, and how to refer to it.
- Of what is too long, a part is shown, with the command that shows the rest. The agent has seen only the part it was shown (CONVERSATIONS 4).
- For a Task: its title, its state, what it waits for, its result or why it was canceled, and the last decision **with the words of the request it was made on** and the note. "Approved" alone does not say what was approved, and it holds for that request only.
- It has seen nothing of what earlier sessions of the agent saw, but for what was copied into it (6), and MUST NOT be told that it has.

**One that goes on has to hear what changed meanwhile, also when that called on nobody.** The owner cancels the Task, and an hour later asks in the workroom how it went. The question wakes the agent. If it is given only that, it goes on with a Task that is canceled.

A turn that gets the calls of one that failed, was lost or ran out SHOULD be told that there was one (PROMPTS 12). That turn may have done half the work, so the agent has to look before it does it again.

Whatever is not the system's own words MUST be set off from them, so that it cannot pass for an instruction of the system or end the block it stands in: messages, titles, notes, the files of memory and what others changed in them, and what the agent program says when it fails.

The standing instructions SHOULD be the same, letter by letter, in every session of their kind: no date, no Task number, no count of what is new. Providers charge less for a beginning they have read before. What varies belongs in the input.

## 8. Connecting an agent program

It has to be able to:

1. **begin a session** in a given directory, with your instructions, your environment variables and an input, without a terminal;
2. **say that a turn is over**, and whether it went well;
3. **be ended**, together with everything it started;
4. **run commands**, which get the environment it was given, and find your command line. Try that with the real program: one that runs commands in a login shell may set `PATH` anew.

So the least that works is one process for each turn: it gets a directory, an environment, the instructions and the whole input of a new session, and when it exits the turn is over, well or not. A program that stays has to be asked when a turn is over; its process does not tell.

It is good if it can also

- **go on with a session** by its id. If it cannot tell "there is no such session" from other errors, begin a new one whenever you are not sure, but never after it may have taken the input (6);
- take input while it works, and say that it took it (3);
- show that it is doing something (2);
- say that a limit was reached, and until when (2);
- say what a turn used and how large the session has become.

What the runner sees to:

- **Nobody sits there.** The program must never wait for someone to confirm a step: start it so that it does not ask, or that asking fails at once. What it has of its own for asking a person or for coming back later is switched off, or the agent is told not to use it.
- **A command knows its turn.** The environment carries a key, by which the server knows which turn is speaking. It is good for that turn alone. Once the turn has ended it is good for nothing, except as 10 leaves open for one that ended well. If you keep a program running between turns, how the key changes is yours to decide. The runner's own key MUST NOT be in the agent's environment.
- **Answers come in new turns.** An agent that has asked all it needs, questions or an approval, has to be told to end its turn then (PROMPTS 1). If it waits in a loop instead, it holds its place, and the answer waits for the turn to end.
- **Unfinished work stays apart.** Two Tasks that change the same repository SHOULD each have a copy of it until they are finished, such as a git worktree. Otherwise one commits what the other has half done, or changes the branch under it. That happens with one turn at a time too: a Task that waits for an answer leaves its changes lying there, and the next Task begins. Whether the runner makes the copy or the agent does is yours to decide. If the agent does, it has to be told to. The session itself can still begin in the agent's own directory, where its memory is (9).
- **What it started can be found again.** The runner notes with each turn which process belongs to it, best as a group, so that it can end all of it, after its own restart too.
- **The instructions stay.** Some programs drop them when they shorten a long session. Then they have to be given with every turn.
- Everything else in your system SHOULD be the same whichever program it is. What is special about one stands in one place.

None of this protects the machine. The agent program runs as the user who runs the runner, and can read what that user can read, other agents' files included. The keys prevent mix-ups, not malice. If you need more than that, give each agent a machine or a container of its own.

## 9. Memory

**Ordinary files** in a directory of the agent's own, which it reads and writes with the tools it has. There is no command for it. One is the **main file** (Pier: `MEMORY.md`), the others are notes of any name in a place you settle. What else lies in the directory is not memory, and need not be kept.

All sessions of an agent share these files, also those at work side by side. So what an agent notes after a private conversation is before the model wherever it speaks next. The system cannot tell what is private in it. It SHOULD ask the agent not to note such things, and tell people that this is so.

**What is shown.**

- A new session is given the main file with its first input. The notes are not shown. The main file says what is where.
- A session that goes on is not given it again. It is given **what others have changed in it** since the session last got it: a person, or another session of the same agent. This comes with its next turn, once. What it wrote itself, it need not be told.
- For this the system keeps, for each session, which version it was really given. Input that was put together and never reached the agent does not count, and what one session was shown says nothing about another.
- More than a set length is not shown (Pier: about 4,000 tokens). Then the text MUST say that this is not all, how long the file is, and where it is. The file itself is not touched.
- A change of memory wakes nobody.

**What belongs in it** is what every later session should know: what people prefer, what was agreed, where things are. Not what the agent is doing now: that is in the Task, and in memory it would soon be wrong and still be believed. The system can only ask for this, in the instructions (PROMPTS 1).

**Who can see it.** The agent and the owner, and nobody else. The owner can read and correct every file of it, and may find something there from a conversation between the agent and somebody else.

**What it was before.** At the end of every turn, and with every correction by the owner, what has changed is kept as a version: who changed it, when, and what the files were. Older versions can be read. When the owner and an agent, or two machines, change the same place at the same time, what each of them wrote MUST still be there: in a note both, one after the other, without what either took away. A file one changed and the other removed stays. Where lines of two sides cannot stand together, as in a program, one keeps the name and the other is kept beside it. So a correction does not go over a file whose latest text has not been kept yet. (Two sessions side by side write into the same files. What one of them overwrites there before a turn has ended, the system never sees.)

**When it cannot be stored just now**, no turn fails for it where the agent has its files. What was to be kept stays on the machine, and the agent works on. It MUST be tried again without a turn to wait for: the agent may have no other on that machine for a long time, or never. (Pier: when the machine is connected again, every ten minutes, and with each turn.)

**On another machine than its own**, if you let an agent have turns there, its files are not there, or are old. Such a turn MUST NOT begin before the memory has been read from where it is stored. When that cannot be done, the turn has failed to start, and the reason is said. Such a machine SHOULD reach the memory no longer than it needs to. (Pier: from when the agent is sent there until seven days after the last time it had a turn there and was done, as something may still be waiting to be stored.) (The checks have one machine, and do not try this.)

## 10. Yours to decide

- How long without a sign of life is too long. (Pier: thirty minutes.)
- For how long an account still counts as what it last was while nobody can say who is signed in to it. (Pier: fifteen minutes. It is looked at all the same before a session is opened, 2.)
- Whether a command that a turn left running may still say something after the turn ended well.
- Whether a turn that runs too long is ended, and whether a session goes on after a turn that failed, was lost or was stopped. (Pier: it goes on after one failure. After the second in a row there, and after giving up, the next turn begins a new one, since what fails may be the session: a provider that refuses something in it refuses every turn.)
- Whether a new session is begun although there is one to go on with. Pier does so when it is both large and old, 128,000 tokens and an hour: going on would cost more than reading up.
- Whether a whole machine can be paused, so that nothing begins there until someone lifts it.
- What a new session is shown of the conversation before its calls.
- In which order two notes stand that were written at the same place in memory at the same time. (Pier: the one that reached the server first comes first.)
- Whether an agent is asked to tidy its memory when nobody waits for it. Pier does so once a week, when something has changed, and when the main file has outgrown what is shown.
- Which model an agent uses, and with which settings, and whether one can be chosen for a single Task (6).

Not here: keeping servers and long commands running after a turn, how the working copies of a repository (8) are made and cleared away, how an account is signed in to, moving an agent to another machine.
