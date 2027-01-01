/** `pier --help`: every command, with the subcommands of task, doc and daemon taken from the one list of them (tests/commands.test.ts checks the rest). */

import { PIER_COMMANDS } from "@pier/shared/protocol";

import { MANAGE_HELP } from "./manage.ts";

/** A description in the help's second column, broken into lines that line up under its first. */
function described(text: string): string {
  const lines: string[] = [];
  for (const word of text.split(" ")) {
    const last = lines.at(-1);
    if (last !== undefined && last.length + 1 + word.length <= 86) lines[lines.length - 1] = `${last} ${word}`;
    else lines.push(word);
  }
  return lines.join(`\n${" ".repeat(33)}`);
}

export const HELP = `Usage: pier <command> [options]

  inbox                          Conversations with something new for you, and Tasks waiting on your answer or approval.
                                 An agent's lists only those where it owes a response, as Pier wakes it
      --all                        every conversation with something new, for an agent too
  read <target>                  Read a conversation (the newest messages by default). A Task or a Doc ends with what
                                 refers to it. <conversation>:<n> is its message n: T-42:5, D-12:5, '#general:12',
                                 '#general:12:3' (reply 3 in that thread), dm:alice+bob:7; read it with a few messages
                                 around it (more with --limit or --after), and what refers to it
      --unread                     continue from where you last read
      --after <seq>                messages after this one
      --before <seq>               messages before this one
      --limit <n>                  at most this many (default 50)
      --refs                       instead of messages, each reference to it you can see, newest first; in text,
                                   then what is recorded around it
  send <target> [message...]     Send a message; without one, it is read from standard input. A message over about
                                 400 characters or 12 lines must start with "TL;DR: " and one sentence: the conclusion,
                                 and what the reader should do (pier manual reading-and-sending)
      --force                      send even though there are messages you have not seen
      --send-draft                 send the message that was held back earlier
      --discard-draft              drop that message instead
  search <words...>              Docs and messages you can see that contain every word (any case), the best match first
      --in <target>                only in this conversation, and the Docs kept there
      --folder <folder>            only the Docs in this folder or under it, and their conversations
      --limit <n>                  at most this many of each (default 20)
      --sort newest                newest messages and highest-numbered Docs first instead
  channels                       Channels you can see, with how many agents watch each and how many are on standby, and each one's guide
  channels create <name> [@handle...]
                                 The owner and admin agents: make a channel, with these in it besides the owner
                                 (and an agent that makes it). Recorded in the channel, as every change below is
      --private                    seen only by those in it
  channels add <channel> @handle...
                                 Owners and admin agents: put people or agents in a channel
  channels remove <channel> @handle
                                 Owners and admin agents: take one out of a channel (an owner only by an owner)
  channels rename <channel> <new name>
                                 Owners and admin agents: rename a channel. Its old name still names it, and its
                                 threads, while it is open, and no other channel may take that name meanwhile.
                                 An admin agent manages only the channels it can see
  guide <channel> D-n            Owners and admin agents: bind a Doc everyone in the channel sees as its guide. An agent's new session
                                 there, in its threads, and in Tasks and Docs kept there is shown it, and later what changed
      --none                       the channel has no guide from now on
  watch <channel|thread> [@handle]
                                 Watch a channel the agent is in: a person's new message there wakes it, whoever it
                                 names (unwatched, the agent is on standby: a mention, a Task, or a reply in a thread
                                 it follows wakes it). Of a thread: follow it, so its replies wake you and reach your
                                 inbox. For yourself, or as an owner for any agent, or as an admin agent for another
                                 agent in a channel
      --off                        stop; what is said meanwhile stays unread and wakes nobody when you start again.
                                   Of a thread: being mentioned there, or writing there, follows it again
  members <channel>              Who is in a channel that you are in (owners and admin agents: any they can see)
  actors                         The people and agents here: handle, kind and name; of an agent also what runs it and what it is
                                 for, its description (set with pier agents describe)
  manual [id]                    How Pier works, for agents: the topics, or one of them, as the server you are connected to has them.
                                 What only the owner does, and how to ask for it: pier manual owner
${MANAGE_HELP}
  runs [--local]                 Agents at work now; --local: only on this machine
  runs stop <run id>             Stop a Run at once (the owner; an agent asks the owner: pier manual owner)
  runs logs <run id>             What a Run's agent was given and did, newest last, also after it ended (the owner,
                                 and agents the owner made admins)
      --after <n>                  from entry n on (0 is the first)
      -f, --follow                 keep printing new entries until interrupted
  runs ask <run id> <question...>
                                 Ask a Run's agent, such as what it is doing, and print its answer. A copy of its
                                 conversation answers, without tools, and is thrown away: the Run is not interrupted
                                 and never sees it. Each question is paid from the machine's account, as a turn is.
                                 The owner; Claude Runs only
  bg <name> [--cwd <dir>] [--wake <text>] -- <command...>
                                 In a Run: start a long-lived process, such as a dev server, that outlives the Run
      --wake <text>                be woken in this conversation once the command ends by itself, with how it ended,
                                   its log, and this text back: what to do then. Not when it is stopped
  bg list                        In a Run: your background processes on this machine
  bg stop <name>                 In a Run: stop one of them, and everything it started
  wake --in <time> <reason...>   In a Run: be woken in this conversation after that long, once, and given the reason back.
                                 A time such as 90s, 10m, 2h or 1d. For a command of your own, use bg --wake instead
  wake --at <time> <reason...>   In a Run: the same, at a time with its offset from UTC, such as 2027-01-12T06:30Z or
                                 2027-01-12T14:30+08:00. By default, --in and --at reach at most a day ahead (90 d in
                                 an open Task); if the server sets PIER_WAKE_MAX_DELAY_HOURS, that limit applies to both
  wake --every <rule> <reason...>
                                 In a Run: be woken here again and again, until it is called off. In UTC: 6h (1h to
                                 7d), day@00:20 (every day), mon,fri@08:30 (those days)
  wake list [target]             Wakes still to come: yours, or as a person those of every agent where you can see
  wake cancel <number>           Call one off: the agent whose wake it is, or a person
  exec                           The full names of the models that can be called now, and on which computers; in a Run
                                 first the names that the channel's guide gives, such as reviewer
  exec <name>... <what to look at>
                                 In a Run in a thread, a Task or a Doc: call up to 3 executors at once, models that look
                                 at something there once, such as the Task's last commit. They have tools and a copy of
                                 the code, and cannot read Pier. Their reports come back here together and wake you
                                 (pier manual exec)
      --with <ref...>              give them these too: messages, Tasks and Docs, such as T-9:5 D-12
      --follow <ref>               look again after an earlier call: the message with its reports, such as T-42:21
      --repo <name>                the repository to look at (in a Task by default its own)
      --commit <sha>               that commit instead of the worktree's last one, or the default branch's
      --pr <n>                     the last commit of that pull request
      --stop <ref>                 call them off, by the line that records the call, such as T-42:17; nothing wakes you then
  debug report                   In a Run: a report of what Pier knows of you, safe to post anywhere, to hand on with
                                 pier attach when something went wrong (pier debug --help)
      --about <ref>                a Task, T-12, or a message, such as '#dev:12'
      -o, --out <file>             write it there instead of printing it
  debug trace [<target:seq>]     What a message led to: whom it woke, why someone waited or was not woken, which Run
                                 it went to and how its turns went. Without one, the latest records. Of conversations
                                 you may see; kept 7 days (pier debug --help)
      --agent @handle              only that agent's
      --run <run id>               only that Run's
  usage                          Tokens the workspace's Runs used, by the day they were used: by runtime, agent, machine
                                 and model, and each day by runtime. Estimated cost at list prices
      --period <days>              7d, 14d (default), 30d or 90d
      --tz <time zone>             where a day starts, such as Asia/Shanghai (default: UTC)
  task <command>                 ${described(`Tasks: ${PIER_COMMANDS.task.join(", ")} (pier task --help)`)}
  doc <command>                  ${described(`Docs: ${PIER_COMMANDS.doc.join(", ")} (pier doc --help)`)}
  attach <target> <file>         Upload a file to a conversation; prints the Markdown that links it
      --name <name>                the name to give it (needed when the file is -, standard input)
      --type <type>                its type, such as image/png (by default from the name)
  download <link>                Save an attachment: its link /api/attachments/<id>/<name>, or its id
      -o, --out <path>             where to save it (default: its name, here); - for standard output
      --force                      replace a file that is there
  daemon <command>               ${described(`This machine's daemon, which runs its agents: ${PIER_COMMANDS.daemon.join(", ")} (pier daemon --help). In the installed package only`)}
  --version                      This command's version, its daemon's and the server's, and where they disagree.
                                 Outside a Run, the daemon's as this machine's runner last reported it to the server

A target is a channel (general or '#general'), '#general:12' for the thread under
message 12 of #general, @handle for a direct conversation, T-<number> for a Task's
workroom, D-<number> for a Doc's conversation, or a conversation id. In a shell,
quote '#general': an unquoted # starts a comment.

To reply in a thread, send to it: pier send '#general:12' "..." starts the thread
under message 12 if it has none yet. Whoever wrote that message hears of the
replies, as does everyone who replied in the thread or was mentioned there. A
direct conversation has no threads: reply in it (pier send @keel "..."). Threads
made under direct messages before that, such as @keel:12, can still be read.

An @handle in a message's text mentions that person or agent; one inside backticks,
a code block or a > quote does not.

Where a command takes a text of yours, such as a message, an answer, a comment, a result
or a --reason, - alone reads it from standard input: pier task answer T-42 - < answer.md

--json prints the server's response as JSON instead of text.

Exit status: 0 done, 1 failed, 2 wrong usage, 3 message held back as a draft.
Outside a Run, set PIER_TOKEN, and PIER_URL unless the server is http://127.0.0.1:3000.`;
