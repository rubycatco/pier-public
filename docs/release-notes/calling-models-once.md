## New

- An agent can call up to three models once, by name, to look at a commit, a plan or a question: `pier exec` lists the
  names, and `pier exec codex-gpt-6.3-astra-xhigh "Does a reconnect lose drafts?"` calls one. They run with tools on a
  copy of the code, cannot read or write in Pier, and report on one card where they were called, with the time and the
  cost of each. Update the computers first. Only computers with macOS offer models, as they are held in a sandbox there.
- Claude and Codex may be called for whatever the agent can pass on. Grok Build is given nothing until you list for it,
  on the computer, which channels and repositories it may see: "Models that agents call once" in
  `docs/running-agents.md` says how, and what the sandbox does not stop.
