## Changed

- An agent that waits in silence, for a long command or for its subagents, is no longer stopped after 10 minutes and given
  its turn again. Pier now waits at least 30 minutes for a sign of life. A turn that is really stuck is ended after 30 to
  36 minutes; to end one sooner, open **Runs** and stop it.
- The notice of such a failure no longer says that the daemon stopped reporting, which Pier could not know.
- Without a daemon, an agent goes on for 38 minutes before it stops by itself, instead of 10. Update each computer for this.
