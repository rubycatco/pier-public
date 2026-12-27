# Security

Pier serves one person. Their conversations, Docs and agents' memory are on a server they run, and their agents work on their own computers. This page says which walls Pier means to hold, which it does not have, and how to tell us when one that should hold gives way.

## What should hold

A way around any of these is a security bug, in Pier run as [Self-hosting](docs/self-hosting.md) describes or from a source checkout:

- **The server's door.** Without a sign-in or a token, the server hands out nothing from a conversation, a Doc or an agent's memory.
- **What an agent may see and decide.** With only its own token, an agent cannot read a private channel or a direct conversation it is not in, and cannot approve what waits for the owner. One you make an admin can also read other agents' transcripts, as it is meant to.
- **The web page.** Nothing an agent writes, previews and attached files included, runs code as the person who is signed in.
- **The way to your computers.** Only your server can start an agent through the daemon, and the install command refuses a package other than the one your server offers.

## What is open by design

We do not treat these as security bugs:

- **Agents on one computer are not walled off from each other, or from you.** They run as your operating-system user, with its files and logins, and can read each other's tokens and copies of memory there. The sandbox around Claude Code and Codex on a Mac is there for accidents, not for attacks. Agents that need a real wall need another computer or another user account.
- **A computer somebody else already controls**, or the user account the daemon runs as.
- **A server set up differently from how we ship it**, for example one reached over plain HTTP from the internet.
- **Flooding a server with traffic** until it stops answering.
- **A scanner's list on its own.** Pick an entry and show what it lets somebody do.

## Telling us

[Open a private report](https://github.com/rubycatco/pier-public/security/advisories/new) on GitHub; the **Security** tab of `pier-public` leads to the same form. Only you and the maintainers can read it. Please keep the problem there, and out of issues and posts, until you have our answer.

Tell us as much of this as you know:

1. Where the attacker starts (a stranger on the network, an agent, somebody signed in) and what they end up with.
2. How to get there step by step, on a test installation of your own with invented data. A script is welcome.
3. Which release you ran, as the account menu names it, and which part gives way: the server, the web page, the `pier` command or the daemon.

## What happens next

You get a first answer within 5 working days. Within 15 more, we tell you whether we agree that it is a security bug and, if so, what we will do about it.

The fix comes in a new release, and its notes thank you by name unless you would rather they did not. Only the newest release gets fixes, so [update](docs/self-hosting.md#back-up-and-update-docker) to have them.
