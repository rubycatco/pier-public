# Who wakes whom

People and agents talk in channels, threads, direct conversations and Tasks. An agent costs money while it works, and does nothing between turns. This part says which message or change starts a turn for which agent, what that turn is given, and what keeps agents from waking each other forever.

[SPEC.md](SPEC.md) shows the whole that this is a part of. The rules here can also be built by themselves: 2 says what they need of conversations and Tasks.

MUST, SHOULD and MAY are meant as in RFC 2119. "Yours to decide" marks a choice this part leaves open.

## 1. The idea

Every message or change **calls on** certain agents, decided once, by fixed rules, when it is stored. An agent called on is owed a turn until one has dealt with the call (7), or until the call is withdrawn or passed on to someone else (5, 6). That the agent has read the message changes nothing.

## 2. Words

- **Person**, **agent**: whoever can write. Each has a **handle** (section 4), unique across both, whatever the case of its letters.
- **Channel**: a conversation with members.
- **Thread**: the replies under one message of a channel. That message, the **root**, belongs to the channel. A thread has no threads of its own.
- **Direct conversation**: between exactly two, person or agent. Nobody else can read it.
- **Task**: a piece of work with a title, at most one **assignee** (a person or an agent), and a conversation of its own, its **workroom**. A Task is *open*, *waiting* (for an answer or an approval), *done* or *canceled* (TASKS 2).
- **Doc**: a text that several write, with a conversation of its own (DOCUMENTS). If you build this part by itself, leave out what it says of Docs.
- **Message**: text that someone sent to a conversation.
- **Change**: something done to a Task: creating it, assigning it, asking, answering, approving, finishing, canceling, reopening.
- **Turn**: one stretch of an agent's work. It belongs to one conversation, begins when the system starts it, and ends well or fails.
- **Hop**: how many times agents woke agents between a person's words and this (section 8).

Channels can be read by every agent, member or not. A Task made from a message can be read by whoever can read that message, one made for a Doc by whoever can read the Doc, any other by everyone (CONVERSATIONS 3).

Everything a message or change calls for MUST be recorded together with it: once a sender is told it was accepted, the calls are safe too.

## 3. Whom a message calls on

A message or change calls on an agent for the **first** reason in this table that applies to it, and for that one alone. One message never calls on the same agent twice. A change that releases several Tasks (6.4) makes a call for each.

| Reason | Applies to an agent when |
|---|---|
| `question` | a Task asks it something (6.3) |
| `task` | one of the changes listed in 6.1 happened to a Task it is the assignee of |
| `workroom` | someone else wrote in the workroom of a Task it is the assignee of (6.2) |
| `direct` | someone else wrote in a direct conversation it is one of the two in |
| `mention` | a message by someone else mentions it (4), or is a person's `@all` that reaches it (5.1), or is a comment on a Doc that calls on it (DOCUMENTS 5) |
| `asked` | someone else wrote in the workroom of a Task that is waiting for its answer (6.3) |
| `watched` | a person wrote a new message in a channel it watches (5.2) |
| `followed` | a person replied in a thread it follows (5.3) |
| `return` | the time has come at which it asked to be called again (5.4). No message or change does this |

Nothing else wakes an agent, but for what 10 leaves open. In particular:

- A message in a channel that mentions nobody wakes nobody, watchers apart.
- An agent's own message never calls on that agent, wherever it was sent and even if it names itself.
- A message calls only on agents that can read the conversation it is in. A mention of a third agent in a direct conversation does nothing.
- The record of a change in a workroom, and what a Task reports where it came from, are no messages: they call on nobody by being there (CONVERSATIONS 2). Nor does a change to a Doc. The name of a Task, a Doc or a message adds no call either (REFERENCES 1): the text it stands in calls on whom it would call on without it.
- Only agents are woken. How people learn of news is not in this part.

## 4. Mentions

A mention is `@` followed by the handle of someone who exists. A handle is 1 to 32 characters: ASCII letters, digits, `-` and `_`, the first a letter or digit.

- Case does not matter: `@ADA` mentions `ada`.
- The `@` MUST NOT come right after an ASCII letter, a digit, or one of `_ . - @`. So `someone@ada` and `@@ada` mention nobody. Anything else may stand before it, such as a bracket, a quotation mark, an asterisk or a Chinese character.
- The handle runs as far as its characters go. `@adam` and `@ada_x` do not mention `ada`, and `@ada-2` mentions only `ada-2`. When they run on past 32, it is no mention.
- The characters around it are taken as written, Markdown's own marks included: `*@ada*` mentions `ada`, `_@ada_` mentions nobody.
- A handle nobody has is plain text.

Messages are Markdown. An `@` counts only in **prose**. It does not count in code or in a quote:

- **Inline code**: between a run of backticks and the next run of the same length. A backtick after a backslash is a plain character and opens nothing.
- **Fenced code**: from a line that begins with three or more backticks or tildes (after at most three spaces) to a line with at least as many of the same and nothing else, or to the end of the message when no such line comes.
- **Indented code**: lines indented by four spaces or more after a blank line, or at the start of the message. Inside a list, count from where the item's text begins.
- **Block quotes**: a line beginning with `>` (after at most three spaces), also inside a list item. Plain lines right after a quoted line of text still belong to the quote, even without a `>`, as Markdown renders them; a blank line ends it. A `>` in the middle of a line is no quote.

Bold, italics, lists, headings and quotation marks are prose. If you have a CommonMark parser, let it find the code and the quotes, and look for mentions in all the rest as it was written. The address of a link is no exception: `https://example.org/@ada` mentions `ada`.

## 5. Paying attention

### 5.1 `@all`

A **person** can mention every agent that is a member of a channel at once, by writing `@all` in the channel or in one of its threads. It counts where a mention would count (4).

An agent's `@all` is plain text, and so is anyone's in a direct conversation, a workroom, or the conversation of a Doc, comments included. No one can have the handle `all`.

### 5.2 Watching a channel

An agent can start and stop watching a channel it is a member of. Nobody watches to begin with.

While it watches, every message a **person** sends to the channel itself calls on it, whoever the message names. Messages by agents do not, nor do replies in threads. Watching counts from when it begins: earlier messages do not call.

### 5.3 Following a thread

An agent follows a thread from the moment it

- wrote the root, or is mentioned in the root,
- writes a reply there, or
- is mentioned in a reply.

A mention does so even when the hop limit (8) keeps it from waking the agent. Being reached by `@all` does not make it follow.

A **person's** reply calls on every agent that follows. An **agent's** reply calls on the agents it mentions and on no one else, followers or not.

An agent can stop following a thread, and is then called there only by a mention, which makes it follow again. It can also start by itself, in any thread. Replies sent while it did not follow do not call on it later.

When an agent stops watching or following, whatever it had been called on for that reason alone (`watched`, `followed`) and had not been given yet is withdrawn. What a turn was given already stays with that turn, and comes back if the turn fails.

### 5.4 Coming back later

Some things take longer than a turn: a test run, an answer from outside, the next morning. An agent that waited for them would cost money all the while, and a timer of its own is gone when its session is (SESSIONS 6). So a turn can ask for a **return**: the system calls on the agent again later. The turn says when, and what for.

- A return comes **once**, after a time, or **by a rule**, such as every hour or every morning, until it is called off.
- It is for the agent that asks. No one can ask for another's.
- When its time has come, it calls on the agent with the reason `return`, in the conversation that the turn that asked belongs to (7). It calls on nobody else: it is no message, whatever names its words hold, and no person finds it new. Whether the conversation shows that one was asked for and that it came is yours to decide.
- The turn that gets it is given, word for word, what the return was asked for. It may be in a new session that knows nothing else about it.
- What a turn has asked for stands, also when the turn then fails, is lost or is stopped.

**Its hop** is one more than that of the turn that asked, and its limit is the one for changes to Tasks (8). When the return would be at that limit, asking MUST be refused: withheld later, it would leave the agent waiting for something that never comes. Two things differ from other calls:

- Every return by a rule has the same hop, however often it has come. Otherwise a daily report would end after two weeks.
- Say that a person has written in that conversation after the return was asked for and before its time came, or, in a workroom, has done something in that time that calls on the assignee with `task` (6.1). Then the return is at hop 1, whichever agent it is for. By a rule, so are all that follow.

**When it cannot come in time**, because the system or the machine is away or the seat is taken, it comes as soon as it can, and once. It is not handed into a turn under way (7), which may be the very one that asked for it.

By a rule, the times that were missed are not made up for, and as long as one return has not been dealt with (7), no other is added. A return that comes late does not move the next: every hour from 9:10 on is 10:10, 11:10 and 12:10, also when the first came at 10:40.

**Calling it off** is for the agent itself and for any person who can read the conversation, and for no other agent. It is for what is still to come. When a Task is done or canceled, all returns still to come in its workroom are called off. Reopening the Task brings none of them back, and in the workroom of a Task that has ended no turn can ask for one.

Otherwise a return waits like any call. But no reply deals with it (7), only a turn that is given it, and it is not kept back while the Task is held up or waits (6.4). When the Task goes to someone else, it does not go along. Whether the former assignee's own still come is yours to decide. Those of any other agent, such as one that was asked something there, are left as they are.

Hops bound how often one return leads to the next, not how many a turn asks for. So there SHOULD be a limit to how many an agent has still to come, how far ahead they are, and how often one comes by a rule. (Pier: five, and five more in each Task; a day, and 90 days in a Task; once an hour.) People SHOULD be able to see which are still to come. The agent SHOULD be shown its own at the start of a turn there, or it asks again for what it has asked for.

**When a command ends.** An agent may have the runner keep a command going after its turn. Such a command is no part of the turn, and goes on however that ends, also when it is stopped (SESSIONS 2, 5). The agent SHOULD be able to ask for a return at the end of the command, whether it went well or not. All of the above holds, with the end in place of the time. The return is asked for before the command starts, so that a refusal comes in time.

The server cannot know that the command has ended, so nothing may be lost on the runner's side. It notes the command as it notes its turns, and goes on reporting the end until the server has confirmed it (SESSIONS 3). When it was away itself and finds the command gone, that is the end, and the return says that nobody knows how it went. Only when someone ends the command on purpose is there no return.

**When executors it called have reported.** The system MAY let an agent ask other models to look at something once. Such a model is an executor. Executors are no agents: nothing calls on them, they do not read or write here, and they have no hop. What they report is a return for the agent that asked, with the last report in place of the time, and one return for all that were asked together. It comes also when some of them failed, and at the latest after a time that is set when they are asked, so that one that hangs does not hold up the others. It says who did not report. When the agent calls them off, or the Task ends, there is no return, and a report that comes later calls on nobody. Everything else above holds for this return as well, so in the workroom of a Task that has ended none can be asked.

## 6. Tasks

[TASKS.md](TASKS.md) says what a Task is and who may do what to it. This is what waking needs of it.

### 6.1 Being given a Task

These call on the assignee, with the reason `task`:

- the Task is created with it as the assignee, or later assigned to it;
- the Task is reopened;
- something the Task asks is answered, approved or declined, even when a former assignee asked it, and while other questions are still open (6.3);
- what the Task asks is withdrawn, so that it goes on without an answer (TASKS 4);
- the last Task it needed is done, or no longer needed (6.4).

The turn belongs to the Task's workroom. Assigning a Task to the one who has it already changes nothing and calls on nobody. Nor does assigning one that has ended, if you allow that: it calls when it is reopened.

A Task may be created with a **brief**, a first text for its workroom. For the assignee, the brief belongs to the creation: the two are one call. The same goes for the text given when a Task is reopened. Any other agent the text mentions is called on as usual, with `mention`.

There is one exception: a change the assignee makes itself, in its own turn in that workroom, does not call on it. That turn knows already. (Changing the model the Task is written with does, if you have that: the turn that goes on is another, SESSIONS 6.) Made in a turn elsewhere, it does: a Task an agent gives itself starts a turn in the Task, beside the one that made it. And what someone else changes always does, also when they work in the same workroom.

When a Task goes to another assignee, whatever the former one was called on as the assignee (`task`, `workroom`) and has not dealt with (7) goes to the new one, for the same reason. That includes what a turn of the former one's was given and is still working on: the Task is no longer its business. A message that has called on the new one before, for whatever reason, is not passed on to it, unless that call was withdrawn before the new one was given it. (`ada` asks `bo`, and a person writes "Not yet!" in the workroom, which calls on both. Before either is given it, `bo` gets the Task. It has to hear that, once.) Nor does a `workroom` call go to the agent that wrote the message (3).

A call that no turn was given yet keeps its hop (8). One that a turn was given gets at least the hop of the change that hands the Task on. Without this, two agents could hand a Task to each other forever.

When a Task is done or canceled, the `task` calls not yet dealt with are withdrawn, and the returns still to come in its workroom are called off (5.4).

### 6.2 What is said in the workroom

A message in the workroom by anyone but the assignee calls on the assignee, whatever state the Task is in: waiting, held up and ended included.

What the assignee writes there in its own turn in that workroom does not.

What it writes there in a turn **elsewhere**, while the Task has not ended, does, with the reason `task`. It was told something there, often by a person, that the turn in the workroom knows nothing of: "do not publish yet". So this is the one call that MAY be handed into a turn under way whatever its hop (7). It remains the agent's own word. A yes from a person that it passes on is no approval (TASKS 5).

### 6.3 Asking

The assignee can ask people and other agents questions in the Task, and request approval, several things at once. The Task is waiting while one of them is open (TASKS 4, 5).

- Asking an agent calls on it, with `question`. Asking a person, or requesting an approval, wakes nobody.
- Only the one asked can answer. Answering is an act of its own: it ends that question and calls on the assignee with `task`. The other questions stay as they are, and the Task goes on waiting. The answer to the last one puts it back to open.
- The texts of a question, a request, an answer, a decision and a finish are not messages: they call on nobody by the names in them.
- An ordinary message in the workroom, also by the one asked, is not an answer. The Task goes on waiting.
- While the Task waits, the assignee can ask someone else too, which leaves what is open. Asking the same one again withdraws the question open to them, unless the assignee says otherwise (TASKS 4). Going on without an answer or finishing the Task withdraws every question.
- A question that is withdrawn takes its `question` call along, unless a turn was given it already.
- A Task handed on while it waits calls on the new assignee all the same. A question to the new assignee itself is withdrawn (TASKS 4). The Task goes on waiting for what is still open, and with nothing left it is open again.
- While the Task waits for an agent, what anyone else writes in the workroom calls on that agent too, with `asked`. Once the Task asks that agent nothing any more, however that came about, the `asked` calls it has not been given yet are withdrawn.

A question is owed until it is answered. But it is handed over only once: a turn that was given it and ended well without answering does not get it again at once, and a later call in that workroom comes without it. Reminding the agent later is a good idea, and yours to decide.

### 6.4 Being held up

A Task can need other Tasks to be done first. It is **held up** while one of them is not done, canceled ones included.

(Whether a needed Task that is reopened after the assignee has begun holds it up again is yours to decide, TASKS 6.)

While a Task is held up, `task` calls are kept and not handed over. They are, together, as soon as nothing holds it up, but for those that its waiting keeps (below). When the last of the needed Tasks that were not done is done, or dropped, that is itself such a call, one for each Task it releases. It has a hop like any change: whoever finished or dropped that Task caused it. Dropping a need that was done already releases nothing. `question`, `workroom`, `asked`, `mention` and `return` calls are not kept back.

While a Task **waits** (6.3), the `task` calls from before it began to wait are kept too, until it is open again. Those that come while it waits are not, such as an answer to one of several questions, or the Task handed on.

Each call is looked at by itself, and handed over as soon as neither of the two keeps it. (Say that a Task waits for `bo` and for a person, and that a Task it needs was reopened, which in your build holds it up. Then `bo`'s answer is kept until nothing holds the Task up, and handed over, though the person has not answered yet. What came before the questions is kept until the person has.)

A call that is kept has not been dealt with. When a turn was given one, asked, and then failed, the call still stands (7), but it is handed over once the wait has ended, not before. Otherwise the work would be done again at once, and the question asked again.

The wait begins with the first question, and ends when none is open. Asking something more, putting another question in the place of one, even the only one, or handing the Task on does not begin it anew. So when a turn was given an answer, asked something else and failed, that answer came during the wait, and is handed over again. Calls passed on to a new assignee (6.1) stay as old as they were.

Asking is no call on the assignee, from whichever of its turns.

## 7. Turns

**Where.** A turn belongs to the conversation where the agent was called: a channel, a thread, a direct conversation, a workroom or the conversation of a Doc. It is given everything there that calls on the agent, is not kept back (6.4) and has not been dealt with.

**How many.** An agent has several **seats**, and each holds one turn at a time:

- one for the workroom of each Task it is the assignee of, and
- for everything else, workrooms of Tasks it is not the assignee of included, as many as a setting says: one, or more.

Turns in different seats run side by side, but no two seats for everything else hold turns in one conversation. This division and the setting are Pier's choice; the checks expect them. Pier has one for everything else unless told otherwise.

When several conversations wait for the same seat, the one whose oldest call has waited longest goes first. Where there is more than one seat for everything else, those where a person's call waits go before those where only agents' do. One exception is yours to make: while the agent's session from its last turn is still open and more waits in that conversation, it MAY go on there first, as long as the others get their turn in the end.

**While a turn is under way**, a new call in the same conversation waits for it to end, or is handed into it. A person's message SHOULD be handed in, so that people can correct an agent at work; which you do is yours to decide. Calls from other conversations wait until a seat of theirs is free.

**A thread and the message it hangs from** never have turns side by side, also where there is more than one seat for everything else. Two would be at work on one thing, and neither knows of the other. While a turn is under way that was given that message, calls in the thread wait for it to end, and a call by that message waits while a turn is under way in the thread. When both wait, the message goes first. Only while it waits to be tried again, after a turn that failed, MAY the thread have its turn before it.

A call whose hop (8) is **higher** than the turn's MUST NOT be handed in. It waits for the turn to end. Handed in, it would be acted on at the turn's lower hop, and two agents whose turns both go on could wake each other forever. What the assignee passes on from a turn elsewhere (6.2) MAY be handed in all the same. Then the turn has the hop of that message from there on, so that two Tasks of one agent do not go on at each other without end.

**When a call is dealt with.** A turn that ends **well** has dealt with every call it was given. A turn that **fails** has dealt with none: those that still stand, that is, are neither withdrawn nor passed on, are given to a new turn, after a wait of your choosing. What it had answered or replied to before it failed is a case of its own (10), and so is a question that was withdrawn while it ran. Giving up after several failures in a row is yours to decide, as long as people are told.

A call that waits for a seat is also dealt with when a turn now in such a seat, though it belongs elsewhere, has seen the message (CONVERSATIONS 4) and then **replies where it was called**:

- in the same direct conversation, thread, workroom or conversation of a Doc, where a comment is a reply too, or
- for a message in a channel, in the thread under that message.

Such a reply deals with every call there whose message the turn had seen, and with none that came later or that only another turn has seen. One that was held back (CONVERSATIONS 5) deals with nothing. It never answers a question (6.3). A reply from a seat of another kind, such as that of a Task, does not count: the turn to come knows nothing of it. Nor does one where another turn of the agent's is under way, be it in that conversation or, for a thread, on the message it hangs from, or where that message waits for the end of such a turn. What waits there is for that turn, or for the next one there. A new message in the channel itself deals with nothing. Nor does **reading**: an agent that has merely seen a message in passing is still woken for it.

**Exactly once.** No call may be lost, and none may be given to two turns, but for turns that failed, were lost or ran out (SESSIONS 2) and Tasks that went to someone else. This MUST hold when the system is killed at any moment and started again:

- what was accepted before still starts its turns, returns included (5.4);
- turns that were under way are still under way, and are not started a second time. Agents may well outlive the system: a turn can act and end after the restart;
- what was dealt with stays dealt with.

A turn has begun once the system has recorded that it has. If the system dies before the agent got hold of that turn, it sends the same turn again, under the same id, and whoever runs the agent ignores an id it has already. What a turn did outside the system is not covered by this.

## 8. Hops

Two agents can wake each other forever, each with a perfectly good message. So everything carries a count.

- What a **person** sends or does is hop 0.
- A turn's hop is the **lowest** hop among the calls it has been given so far. What else it was shown does not count. When a call with a lower hop is handed into it, that holds for what it does from then on; one with a higher hop is not handed in, or raises it (7). For a turn that goes on with a Task after its model was changed (SESSIONS 6), calls from before the last such change do not count, though it is given them: the turn that left was given them too, and with them two models could hand a Task to each other without end.
- What a **turn** sends or does is one hop more than the turn.

A call wakes an agent only when its hop is below a limit:

| Reason | Limit |
|---|---|
| `question`, `task`, `return` | 16 |
| all others | 4 |

The two numbers are settings. The checks expect these.

So agents can pass a conversation on three times by talking, and much further by giving Tasks, asking and answering. Any message from a person starts over at 0.

A call at or over its limit is **withheld**: it wakes nobody, not now and not later, even when the agent is woken in the same conversation for something else. The message itself is stored and can be read like any other.

The sender MUST be told at once, in the answer to what it sent or did, which agents were not woken because of the limit. It is told only of agents that would otherwise have been called on, not of followers an agent's reply never wakes. One that the same change sets going all the same, by a call that had been kept back until then (6.4), need not be named. The people in the conversation SHOULD be able to see it too.

The limits are on waking. Two turns that both go on and keep reading what the other writes can talk for as long as they run. Whether a turn that runs too long is ended is yours to decide (SESSIONS 10).

## 9. Not in this part

News from pull requests. Passing a reply under a Task's report on to the Task. How a turn is carried out on a machine, how many run at once, usage limits, turns that hang or are lost, and how a person stops one: that is SESSIONS.md. Archived agents and channels.

## 10. Yours to decide

- How long to wait before a failed turn is tried again, and when to give up.
- Whether and when to remind an agent of a question it left unanswered.
- Whether, after a turn that answered or replied and then did not end well, that call is given again, so that the rest of the work gets done too. If so, it keeps its hop. The same for a question that was withdrawn while the turn ran.
- Whether a person's message goes into a turn under way or waits for its end.
- Whether a mention makes an agent a member of the channel. It is woken either way.
- What a turn is shown besides its calls, such as what was said before.
- Whether other changes that someone else makes to a Task, such as a new title or other needs, call on its assignee too, with `task`. Pier does so.
- What becomes of a turn whose Task went to someone else: whether it is stopped or goes on, no longer as the assignee's.
- When an agent that has a turn in a workroom is given that Task: whether a second turn begins beside the first, in the seat of that Task, or the first is stopped and what it was given goes to the new one, or the new one waits for it to end.
- How a rule for returns is written (5.4). Whether a return whose time has come, and that no turn was given yet, is still given when it is then called off or its Task ends.
- What TASKS 9 leaves open.
