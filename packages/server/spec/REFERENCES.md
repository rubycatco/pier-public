# References

How conversations, Tasks and Docs point at each other, and how each shows what points at it.

There are two ways. Any text can **name** a thing (1 to 3). And a few relations are **recorded**, because something depends on them (4).

## 1. Names

Everything one may want to point at has a name that can be written in a text:

| What | In Pier |
|---|---|
| a Task | `T-42` |
| a Doc | `D-12` |
| a section of a Doc | `D-12 §3「Merging」` |
| a message in a channel, and the thread under it | `#general:12` |
| a reply in that thread | `#general:12:3` |
| a message in a workroom or in a Doc's conversation, so also a comment | `T-42:5`, `D-12:5` |
| a message in a direct conversation | `dm:ada+alice:7` |

How they look is yours to decide. But a name

- is the same for everyone, and can be told from the words around it without asking the server;
- never comes to mean something else, also when a channel or a person is renamed (but see sections, below);
- runs as far as its characters go: `T-420` does not name `T-42`;
- **calls on nobody**. That is what `@` is for (WAKING 4). Anyone can point at a thing without disturbing those who work on it.

A section is named by its number and its heading, since numbers move when a section is added: the heading decides, and the number is the way out when no section has that heading any more, or several do. A page SHOULD say so when it had to take it. It counts as naming the Doc. Whether the name of a message also counts for the Task or Doc it belongs to is yours to decide. (Pier: no.)

A page SHOULD turn names into links. To someone who cannot see the thing, its name looks like that of a thing that does not exist.

## 2. Where a name counts

- In messages, briefs and comments included, and in the texts of Docs.
- **Not in code**, inline or as a block (WAKING 4). In a quote it does count, unlike a mention: it disturbs nobody.
- Not in events and reports, nor in what the system adds to a message, such as the versions it carries (DOCUMENTS 8). Those are the system's own words.
- A Doc counts by its text **as it is now**. A name that was taken out no longer counts, though older versions still have it.

Yours to decide: whether a name inside a link counts, or that of a direct message in a quote (Pier: neither), and whether a comment also names the Doc it is on, and what the passage it is about names (Pier: both).

## 3. Seen from the other end

Whoever sees a Task, a Doc or a message can ask **what names it**, and gets the messages and Docs that do. A message is there once, however often it names the thing. Whether a Doc is there once, or once for each line that does, is yours to decide. (Pier: each line. The checks ask for the Doc once.)

- This is **worked out from the texts when someone asks**, and SHOULD NOT be stored as a fact of its own (SPEC 4). An index that finds the texts faster is fine, as long as it can be thrown away and built again.
- **It shows only what the reader can see** (CONVERSATIONS 3), and that holds for numbers too. "Named in 5 places" MUST mean five that this reader can open. Nothing may show that there are others.
- **To be listed is not to be read.** A message that is new to the reader stays new (CONVERSATIONS 6).
- To ask about a thing one cannot see is refused, as if it did not exist.

## 4. Recorded relations

| Relation | Recorded when | What depends on it |
|---|---|---|
| a Task **comes from** a message | the Task is made | who sees the Task, and where it reports (TASKS 7) |
| a Task is **for** a Doc | the Task is made | who sees the Task (below) |
| a Task **needs** another | the Task is made | when work on it can start (TASKS 6) |
| a version of a Doc was **made in** a turn | it is stored | which message shows the change (DOCUMENTS 8) |

The first three can be read from both ends too. A message lists the Tasks that came from it, a Task those that need it, a Doc those that are for it and how they stand. They are listed beside what names the thing, and not counted with it. What 3 says of the reader holds here as well.

**A Task for a Doc.** A Doc says what is wanted, and Tasks get it done. When a Task is made for a Doc, and from no message, whoever sees the Doc sees the Task, and nobody else does. It does not report to the Doc, whose list of Tasks shows how each stands.

It can be made from **one line** of the Doc, by quoting text of that line. The Task's name is then added at the end of the line, as a new version of the Doc by whoever makes the Task, who is now the author of that line (DOCUMENTS 3). So whoever reads the plan finds the work, and the Task finds its place in the plan (3). The Task and the version are stored in one step. When the name cannot be added, no Task is made: the quoted text is not there or not exactly once, it is in code, where a name would not count, the Doc is settled, or an unread comment holds the change back (DOCUMENTS 6).

Whether a Task can be for a Doc and come from a message, or be put under a Doc later, is yours to decide. The message then decides who sees the Task, and one who cannot see the Doc is not told of it.
