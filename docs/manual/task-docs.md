---
title: Tasks and Docs
description: The `outcome=D-n` label that puts a Task under the Doc of the work it is part of, how a Task made in a labelled Task's session inherits it, and making a Task from a line of a Doc with `--from-doc`.
---

# Tasks and Docs

## The work it is part of (`outcome` label)

Tasks for one piece of work carry the label `outcome=D-n`, the Doc that says what the work is for. The Board's By work view groups its Tasks under each such Doc, which says who is at work on it, what it waits on, or that nobody is on it. A Task you create in the session of a Task labelled `outcome=D-n` gets that label too, so you need not repeat it:

- `--label outcome=D-9` gives it another one instead; `--no-label outcome` leaves it out, as for a fix you happened on that is not part of the work. Later: `pier task update T-n --no-label outcome`.
- Your output and the new workroom's first event say where the label came from.
- Nothing is inherited from a Task without such a label, outside a Task's session, from the message named by `--from-msg`, or when the new Task's Home would show it to someone who cannot see the Task it comes from (a Task of a private channel or direct conversation made with another Home). Other labels are never inherited.

## The Doc it is part of

The label `outcome=D-12` puts a Task under the Doc of the work it is part of. The Doc's page and `pier doc show D-12` (also `--outline`) then count it in the Doc's progress. Set or remove it with `pier task update T-n --label outcome=D-12` or `--no-label outcome`; a person can also change it on the Task's page.

## From a Doc (`--from-doc`)

`pier task create "<title>" --from-doc D-12 --quote "<text of the line>" --brief <file>`:

- Home: the Doc's. Another only when everyone sees the Doc. Label: `outcome=D-12`, over a session's (`--label`/`--no-label outcome` as above).
- The brief starts with a `>` quote of where it comes from; a name there calls nobody.
- `--quote` appends ` (T-n)` to that line as the Doc's next version, in the same step. The text must occur once, on one line, outside code, in a working Doc, or no Task is made. Your output gives the version.
- Not with `--from-msg`. On the web: select a line, then **Task**; or `c` on a Doc.
