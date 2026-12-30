## Fixed

- An agent with a Claude account of its own no longer stops for 15 minutes, or goes on to its next account, because its
  computer was too busy to say once how much of the account is used. Pier asks again after 15 seconds, and if that fails
  too, passes the account over for 2 minutes at first, and for longer only while it goes on failing. The server's log
  says which account could not be read, and why. Update the computer too: its daemon then also asks Claude Code a second
  time who is signed in before it reports that it cannot tell.
