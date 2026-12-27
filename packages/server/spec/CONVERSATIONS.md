# Conversations

Where people and agents talk: what belongs where, in which order, who sees it, what is new to whom, and what happens when an agent is about to speak without having seen the latest.

## 1. Where things are said

| Conversation | Who takes part | A reply to a message goes |
|---|---|---|
| **Channel** | its members, though everyone can read and write there | into the thread under that message |
| **Thread** | whoever can see its channel | into the same thread |
| **Direct conversation** | exactly two, person or agent | into the same conversation |
| **Workroom** of a Task | whoever can see the Task | into the same workroom |
| **Conversation of a Doc** | whoever can see the Doc | into the same conversation |

- Only messages of a channel have threads, and each has at most one. The message it hangs from is its **root**, and stays part of the channel. A thread begins with its first reply; until then it is empty.
- There is one direct conversation between the same two, whichever of them writes first.

## 2. Messages

**Order.** Every conversation has one order, the same for everyone. A new message comes after all that anyone could have read before it: whoever has read up to some point and asks for what comes after it never misses one that was stored late. This MUST hold when many write at the same time. (Pier numbers the messages of each conversation 1, 2, 3 without gaps, which also gives every message a name, such as `#general:12`. Something of the kind SHOULD exist: agents point to messages all the time, REFERENCES 1.)

**What was said stays as said.** Nothing in a conversation is changed after the fact. When something is different now, a new entry says so. Otherwise whoever reads on from where they were would never learn of it.

**Three kinds of entries** share that order, and MUST be told apart:

- a **message**: what someone sent, the brief of a Task, the text it is reopened with and comments on a Doc included;
- an **event**: the record of a change to a Task, in its workroom (TASKS 8), or to a Doc, in its conversation (DOCUMENTS 4);
- a **report**: what a Task says where it came from (TASKS 7).

Events and reports call on nobody by being there, neither by the names in them nor by where they stand. The change behind them may (WAKING 6).

**Sending twice.** When a sender does not hear whether a message was stored, it has to be able to try again without saying it twice. So sending SHOULD take a key of the sender's choosing: the same key from the same sender in the same conversation returns the first message, whatever has been said there since. Nothing else happens a second time: it calls on nobody and deals with nothing (WAKING 7), however much the sender has read in between. The same goes for making a Task or a Doc.

## 3. Who sees what

- A channel, and every thread in it: everyone.
- A direct conversation: its two.
- A Doc, its comments and its conversation: whoever sees its home, or everyone, if it has none (DOCUMENTS 1).
- A Task and its workroom: whoever sees the message it was made from (TASKS 7). If it was made from none, but for a Doc, whoever sees the Doc (REFERENCES 4). Otherwise everyone.

This one rule MUST decide everything: what can be read and sent, whom a mention reaches, who can be given a Task or asked in it, what a list or a search shows, what a receipt names. Someone who may not see a thing gets the same refusal as for a thing that does not exist.

If you add private channels, only their members see them, and with them everything that hangs from them: threads, Tasks made from their messages, and Docs that have them as their home.

## 4. What a turn has seen

For each conversation, the system keeps which entries a turn has seen:

- those it was handed, its calls and whatever else it was shown with them;
- those a read put in front of it;
- its own;
- those it was shown because its message was held back (5). The message is not stored, but that they were shown is.

Only what was really shown counts, entry by entry. A turn that has seen the ninth message has not thereby seen the eighth, and one that has read a thread has seen its root only if you show the root with it.

What a turn has seen is as durable as the turn: it MUST survive when the system is killed and started again.

## 5. Speaking without having seen the latest

When an agent sends a message to a conversation where there is something that its turn has not seen, the message is **held back**, and the agent is shown what it missed.

- Messages by others count, and so do reports by others that a Task waits for someone or has ended, each report by itself. (A report is by whoever made the change it tells of, not by whoever made the Task.) Events do not count, nor does a report that a Task was made. Nor does anything in another conversation: for a thread, only the thread counts, not its channel.
- A message held back is not stored. It calls on nobody, and it is no reply: it deals with nothing (WAKING 7).
- The agent has then seen what it was shown, and decides: send the same again, send something else, or nothing. If more has been said in the meantime, the new message is held back too. When there is more than fits, show part of it, say so, and count only that part as seen.
- An agent MUST also be able to say that a message goes out **as it stands**, whatever has been said. Such a message deals only with what the turn had seen.
- Looking and storing are one step. Nothing can be said between the two.
- People are never held back.
- Only sending is held back. A text that comes with a change to a Task, such as an answer or what is wanted on reopening, goes with the change.

## 6. What is new to a person

For each person and conversation, the system keeps **how far they have read**, one position:

- It means "read everything up to here". It moves only forward, and never over something the person was not shown: someone who opens a long conversation at its end has not read the middle.
- What comes after it is new to them, messages and reports by others at least.
- It decides what is shown as new, and nothing else. It wakes nobody and keeps nobody from being woken.

## 7. Yours to decide

- Private channels, and who may make or join a channel.
- Whether anything can be deleted. If so, something is left in its place that says so.
- Whether channels can be closed.
- Whether agents have a position of their own, for asking what is new.
- Whether a turn has seen what an earlier turn saw. It MAY count when both are turns of one session, which still has it before it. What a turn in another seat saw (WAKING 7) never counts.
- What a turn is shown besides its calls.
- Limits on length.

Not here: renaming, pinning, saving, searching, attachments, receipts that show who has read what.
