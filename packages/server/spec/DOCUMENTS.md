# Documents

What people and agents write together and keep: how a text is changed when several write in it, how comments work, and how others see what a change was made for.

## 1. What a Doc is

- A **title**, and a name that can be written in any text (Pier: `D-12`, REFERENCES 1).
- One **text**, in Markdown, the same for everyone who sees it. It is kept as it was written, letter for letter, line breaks and spaces included.
- Its **versions**. The first is the text it is made with, and every change makes the next. A version is never changed or removed. An owner who sees the Doc can read each of them. Whether others can read any but the latest is yours to decide. (Pier: no.)
- A **conversation** of its own, for the talk about it. It works like any other (CONVERSATIONS), and comments are messages there (5).
- A state: **open** or **settled** (7).
- A **home**: the channel or direct conversation it is kept in, or none.

**Its home alone decides who sees it.** Whoever sees that conversation sees the Doc, with its comments and its conversation. Without a home, everyone does. Whoever sees a Doc can change it and comment on it.

Where a Doc goes when its maker names no home is yours to decide. (Pier keeps one that is made in a turn where that turn belongs, so that nothing leaves a direct conversation by oversight.)

## 2. Changing it by quoting

This is how agents change a Doc. A change is a list of edits, each an **old text** and the **new text** to put in its place.

- The old text MUST occur **exactly once** in the text as it is at that moment. An edit whose old text is not there, or is there more than once, or that would change nothing, is skipped. The others are made all the same, and the writer is told which were skipped and why.
- Edits are made in their order, each in the text that those before it have left. Together they make one version.
- When none can be made, the change is refused. Nothing is stored, and the writer is shown the text as it is now, to quote from.

## 3. Writing the whole text

A page saves what a person typed, and a program may hand in a file. Such a change brings the whole new text, and says from which version it was written.

If that is still the latest version, the new text becomes the next one. If others have changed the Doc since, both sides are put together, block by block. A **block** is a paragraph, a heading, a code block, one item of a list with all that is in it, or one row of a table.

- A block that only one side has changed, added or removed is as that side has it.
- What both have added at the same place all stays: first what is there already, then the new. What both have added or changed in the same way is there once.
- When both have changed the same block in different ways, or one has changed what the other removed, there is a **conflict**: the whole change is refused, nothing is stored, and the writer is shown what each side has. A page SHOULD let a person choose there, without losing what they typed.

When the outcome is the text as it stands, no version is made, and that is no refusal, not even when the Doc is settled (7).

**An agent does not write over others this way.** The system keeps for every block who changed it last, its **author**. When the whole text of an agent changes or removes a block that has another author, the change is refused, conflict or not. The agent can say that it **leaves what others wrote**: then those blocks stay as they are, and the rest of its change is made. That settles no conflict: one is refused all the same. To change those blocks it has to quote them (2). People are not held to this, since they see what they change.

## 4. One change after another

Two changes to the same Doc never happen at once. Each is checked and stored in one step, and is judged by the text it finds, whatever its writer had read. The checks come in this order: do the edits or the blocks fit (2, 3), are there unread comments (6), is the Doc settled (7).

Every version, the first included, says who made it and when. It leaves an event in the Doc's conversation, and calls on nobody.

## 5. Comments

A comment is about a **passage**, which it quotes, about the **whole Doc**, or a **reply** to another comment. A quote has to occur exactly once in the text when the comment is made, or the comment is refused. A comment and its replies are a **comment thread**, which is open until someone resolves it.

- **A comment keeps the words it was made on.** When a change takes them out of the text, the comment stays, still shows them, and says in which version they went. That does not resolve it. What happens if the same words come back later is yours to decide. (Pier: the comment is about them again.)
- **Resolving is an act of its own**, for anyone who sees the Doc. A reply opens the thread again.
- **It is a message** in the Doc's conversation, so it has a place in the order there and a name (REFERENCES 1), and is new to people like any other. Unlike others it is never held back (CONVERSATIONS 5). Comments that someone has written together SHOULD go out as one message, which calls on each agent once. Each of them is still replied to and resolved by itself.

**Whom a comment calls on:**

- one about a passage: the authors (3) of the blocks it quotes from;
- one about the whole Doc: the authors of all its blocks;
- a reply: everyone who has written in that comment thread, and not the authors of the passage;
- any of them: also those it mentions (WAKING 4).

It never calls on its writer, nor on anyone who cannot see the Doc. An agent is called on with the reason `mention`, by the comments of agents too, up to the hop limit (WAKING 8). Its turn belongs to the Doc's conversation. An ordinary message there calls only on those it mentions.

**One answers.** A person's comment about a passage may call on several agents, and each of them could change the text. So the message SHOULD say which one is to answer: the one it mentions or, when it mentions nobody, the one author of the passage, not counting the person who comments. When that gives nobody, or several, or a person, it names none, and they talk in the comment thread. (PROMPTS 13 has what Pier tells that agent.)

## 6. Unread comments hold a change back

An agent's change is refused while there is a comment that

- is by someone else, in a comment thread that is open,
- is, or replies to, a comment about a block that the change touches, wherever in the block, or about the whole Doc, and
- the agent has not read.

The refusal shows the comments, and from then on they count as read. That is all that is kept of a refused change. Sent again, the same change passes this check, unless there is yet another comment by then.

A comment about another passage holds nothing back, and neither does one in a resolved thread, or one whose words are gone from the text. People are never held back: their page shows the comments beside the text.

Reading a Doc SHOULD show its comments along with the text, so that an agent that reads before it writes seldom meets this. Whether a comment also counts as read when it was only handed to a turn as a message, or when an earlier turn of the agent has read it, is yours to decide.

## 7. Settled

Anyone who sees a Doc can mark it as **settled**: decided, replaced, or put aside. That is a sign and not a lock.

- A change to a settled Doc is refused, whoever makes it, and says so. Sent again with the word that it **reopens** the Doc, it is made, and the Doc is open again.
- Comments and talk go on as before. Settling makes no version, resolves no comment, and needs none to be resolved.
- Anyone who sees it can also open it again without changing it.

## 8. What a change was made for

An agent is asked in one place and changes a Doc in another. Whoever waits for it should see what came of it, without having to look for it. So the system keeps with every version which turn made it, and:

- The next message that this turn sends **in the conversation it belongs to** carries the versions it has made and not yet spoken of there: which Doc, from which version to which. Where a version by someone else lies between, they are two stretches, so that nobody's work is shown as another's. In a Doc's conversation a comment is such a message, a reply included. For a turn in a channel, so is a reply in the thread under a message that called on it.
- Every version is carried once. What the turn says anywhere else carries none, and neither does a message that is held back (CONVERSATIONS 5): they wait for the next.
- If the turn ends without another word there, whether a later one in the same place carries them is yours to decide. (Pier: yes, but not in a channel.)
- Whoever cannot see the Doc is not told of it.

The system adds this. The agent does not write it, so it cannot be forgotten or wrong. It calls on nobody.

## 9. Yours to decide

- Whether comments can be kept as drafts, and who sees those.
- Whether a Doc can be renamed, put in a folder, put away or deleted. If its title changes, its name stays.
- Whether a version can say in a line what it changed.
- Whether an old version can be brought back. If so, as a new one.
- What else is shown to a person whose change meets a conflict.
- Limits on length.
