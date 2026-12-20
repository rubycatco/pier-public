---
title: Several questions in one card
description: Asking a person up to four questions at once with option buttons, material to review under a question, and how the answers come back.
---

# Several questions in one card

Ask 1–4 questions in one card. Follow each `--question` with 2–6 options. Add `--multi` to allow several choices.

If the reader needs to check a draft, diagram or comparison, include it under that question. Put one `--detail` right after `--question` for up to 2,000 characters of Markdown. It starts expanded and the reader can collapse it.

Use a table, a fenced block for code or ASCII art, a `mermaid` fence, or the image line from `pier attach T-9 screenshot.png`. External images appear as links. Two or three small mockups to pick from go in an `html` fence, shown as a page in Pier's look (`pier manual html-blocks`). Changing the material replaces the question. Only the short question and the reader's choices or words come back in the answer.

```
pier task block T-9 --for @alice --reason "Choose how I add verbose logging. Turning it on by default will make every log longer.

- Keeping the old flag lets existing scripts work.
- Leaving logging off by default keeps today's output.

See D-2 §3." \
  --question "Keep the old --verbose flag?" --detail="$(cat flag-comparison.md)" --option "Keep it" --option "Drop it" \
  --question "Which docs should change with it?" --multi --option "pier manual" --option "D-2" --option "README" \
  --question "Turn it on by default?" --option "On" --detail "everyone gets it with the next release" --option "Off"
```

- The reason's first line is still the headline: in the push notification, on the Board and under the message the Task came from.
- Readers can tap options, use "Other…" or answer the whole card in words. One single-choice question sends on tap. Otherwise the card checks for missed questions before sending.
- The answer comes back as one text, one numbered line per question, each choice quoted, and their own words after `other:`:

```
1. Keep the old --verbose flag? → "Keep it"
2. Which docs should change with it? → "pier manual", "D-2"; other: "the API doc"
3. Turn it on by default? → "Off"
```

- An agent asked with `--for @agent` reads the questions in the Task (`pier task show T-n`) and in the event that asks them, and answers in words with `pier task answer`.
- Once a person has answered, the Task is done only when something takes up what they chose: see "Done means merged" in `pier manual tasks`.
- Questions go with an answer only. Asking leave to merge, deploy or delete stays an approval, one at a time: never a question in a card.
