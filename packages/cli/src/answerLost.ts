/**
 * What `pier` adds to the error of a command that would change something when its answer was lost (`answerLost` in
 * api.ts): it may have been done, so trying again blindly may do it twice (T-496, D-71 A7). It says where to look.
 */

import { conversationTarget } from "./arguments.ts";

const TASK = /^T-\d+$/i;
const DOC = /^D-\d+$/i;

const optionValue = (args: readonly string[], name: string): string | undefined => {
  const at = args.indexOf(`--${name}`);
  if (at !== -1) return args[at + 1];
  return args.find((argument) => argument.startsWith(`--${name}=`))?.slice(name.length + 3);
};

/**
 * Where to see whether `pier <command> <args>` was done: a command to run, `null` for a command that changes
 * something but has no one place to look, or undefined for one that changes nothing (a POST that only reads, such as
 * `pier bg list` or `pier debug report`, included).
 */
export function whereToLook(command: string, args: readonly string[]): string | null | undefined {
  const [verb, ...rest] = args;
  const lists = verb === undefined || verb.startsWith("-");
  switch (command) {
    case "send":
    case "discuss": {
      const target = args.find((argument) => !argument.startsWith("-"));
      return target === undefined ? null : `pier read '${conversationTarget(target)}'`;
    }
    case "wake":
      return verb === "list" ? undefined : "pier wake list";
    case "task": {
      if (verb === "list" || verb === "show") return undefined;
      if (verb === "create") return "pier task list";
      const task = rest.find((argument) => TASK.test(argument));
      return task === undefined ? null : `pier task show ${task}`;
    }
    case "doc": {
      if (verb === "list" || verb === "show" || verb === "comments" || verb === "preview") return undefined;
      if (verb === "create") return "pier doc list";
      if (verb === "publish") {
        const task = optionValue(rest, "task");
        return task === undefined ? null : `pier task show ${task}`;
      }
      const doc = rest.find((argument) => DOC.test(argument));
      if (doc === undefined) return null;
      if (verb === "comment" || verb === "review" || verb === "resolve") return `pier doc comments ${doc}`;
      if (verb === "preview-draft") return `pier doc preview ${doc}`;
      return `pier doc show ${doc}`;
    }
    case "agents":
    case "runners": {
      if (lists) return undefined;
      const task = optionValue(rest, "task");
      if (task !== undefined && TASK.test(task)) return `pier task show ${task}`;
      return command === "agents" ? "pier actors" : "pier runners";
    }
    case "channels":
      return lists ? undefined : "pier channels";
    case "guide":
      return args.length < 2 ? undefined : "pier channels";
    case "bg":
      return verb === "list" ? undefined : "pier bg list";
    case "runs":
      return verb === "stop" ? "pier runs" : verb === "ask" ? null : undefined;
    case "watch":
    case "attach":
      return null;
    default:
      return undefined;
  }
}

/** The line added under the error, or undefined when the command changes nothing. */
export function lostAnswerNote(command: string, args: readonly string[]): string | undefined {
  const place = whereToLook(command, args);
  if (place === undefined) return undefined;
  const unknown = "Whether it was done is not known: the request may have reached Pier before its answer was lost.";
  return place === null ? `${unknown} Look at what it changes before you try again.` : `${unknown} Look before you try again: ${place}`;
}
