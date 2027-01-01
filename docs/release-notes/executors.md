## Changed

- A model that an agent calls once with `pier exec` is now called an executor on the page, in the manual and in what
  Pier tells agents. The command, the full names of the models and the reports are as they were.

## New

- A channel's guide can name executors: a code block of the language `executors` with a line such as
  `reviewer: codex-gpt-6.3-astra-xhigh --with D-12`. Agents there then call `pier exec reviewer "Does this lose drafts?"`,
  and to change the model you change that line. The executor works by the Doc on its line, such as your review checklist.
- An executor can hand over pictures with its report: up to four PNG, JPEG or WebP files. With a model that draws, such as
  Codex, `pier exec codex-gpt-6.3-astra-high "Draw a fox at a harbour"` brings the picture back into the conversation.
