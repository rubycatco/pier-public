/** The workroom keeps a request and its reply as separate events, sometimes on different pages. */
import {
  MAX_TASK_WAITING_OPTIONS,
  MAX_TASK_WAITING_QUESTIONS,
  MIN_TASK_WAITING_QUESTION_OPTIONS,
  QUESTION_DETAIL_PREFIX,
  type TaskWaitingOption,
  type TaskWaitingQuestion,
  type WaitingQuestionPick,
  readDiscussed,
  STILL_WAITING,
} from "@pier/shared/protocol";

export interface QuestionAnswer extends WaitingQuestionPick {
  readonly question: string;
}

export interface TaskWait {
  /** `discussed`: the owner answered a request for approval in words, to talk it over first; nothing was approved. */
  readonly kind: "answer" | "approval" | "external" | "answered" | "discussed" | "approved" | "declined";
  /** Follows the sender's handle. */
  readonly action: string;
  /** On a request: the handle (without `@`) of whom it asks, when the event names them. */
  readonly whom?: string | undefined;
  readonly transition: { readonly from: string; readonly to: string } | undefined;
  /** On a request: asked beside what the Task asks already, which stays asked. Otherwise it takes its place. */
  readonly also?: true | undefined;
  /** On a request: what the Task asks no more as it asks this, by number. */
  readonly ends?: readonly number[] | undefined;
  /** On a reply: which request it is for, by its number, said when the Task asked several things (`answered [12]: …`). */
  readonly replyTo?: number | undefined;
  /** On a reply: the Task still waits for something else it asked. */
  readonly stillWaiting?: true | undefined;
  /** The request, plain answer or decision text. */
  readonly text: string;
  readonly questions?: readonly TaskWaitingQuestion[] | undefined;
  readonly answers?: readonly QuestionAnswer[] | undefined;
}

const CARD = "\n\nQuestions:\n";
const RETURNED = { from: "waiting", to: "in progress" };
/** How a reply ends: the Task goes on, or still waits for something else it asked (T-1155). */
const ENDS = [
  [`; ${RETURNED.from} → ${RETURNED.to}`, { transition: RETURNED }],
  [`; ${STILL_WAITING}`, { transition: undefined, stillWaiting: true }],
] as const;
/** A Task can be handed on with the request (`updateTask` writes that first), which its row says too. */
const REQUEST = /^(?:gave it to (@[a-z0-9][a-z0-9_-]{0,31}); )?(?:(in progress → waiting); )?(?:no longer asks (\[\d+\](?:, \[\d+\])*); )?(also )?waits for (something outside Pier|an answer|a person's answer|a person's approval)(?: from (@[a-z0-9][a-z0-9_-]{0,31}))?(?=$|: |\n\nQuestions:\n)/;
const OPTION = /^   - ("(?:[^"\\]|\\.)*")(?:: (.+))?$/;

/** The quoted strings in both directions are JSON. Punctuation inside one never separates choices. */
function unquote(value: string): string | undefined {
  try {
    const text: unknown = JSON.parse(value);
    return typeof text === "string" && text.trim() !== "" ? text : undefined;
  } catch {
    return undefined;
  }
}

/** Read only a complete list in the format of waitingQuestionLines. Keep unfamiliar text intact. */
function readQuestions(list: string): TaskWaitingQuestion[] | undefined {
  const questions: TaskWaitingQuestion[] = [];
  let options: TaskWaitingOption[] = [];
  const lines = list.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const header = /^(\d+)\. (.+) \(choose (one|any)\)$/.exec(line);
    if (header !== null) {
      if (header[1] !== String(questions.length + 1) || questions.length >= MAX_TASK_WAITING_QUESTIONS) return undefined;
      options = [];
      const detail: string[] = [];
      while (i + 1 < lines.length) {
        const next = lines[i + 1]!;
        if (!next.startsWith(QUESTION_DETAIL_PREFIX)) break;
        detail.push(next.slice(QUESTION_DETAIL_PREFIX.length));
        i++;
      }
      questions.push({ text: header[2]!, ...(detail.length ? { detail: detail.join("\n") } : {}), ...(header[3] === "any" ? { multi: true } : {}), options });
      continue;
    }
    const option = OPTION.exec(line);
    if (!option || !questions.length || options.length >= MAX_TASK_WAITING_OPTIONS) return undefined;
    const text = unquote(option[1]!);
    if (text === undefined) return undefined;
    options.push({ text, detail: option[2] });
  }
  return questions.every((question) => question.options.length >= MIN_TASK_WAITING_QUESTION_OPTIONS) ? questions : undefined;
}

function readPick(value: string): WaitingQuestionPick | undefined {
  const chosen: string[] = [];
  if (value === "(no answer)") return { chosen };
  let rest = value;
  while (rest.startsWith('"')) {
    const quoted = /^"(?:[^"\\]|\\.)*"/.exec(rest)?.[0];
    if (!quoted || chosen.length === MAX_TASK_WAITING_OPTIONS) return undefined;
    const choice = unquote(quoted);
    if (choice === undefined) return undefined;
    chosen.push(choice);
    rest = rest.slice(quoted.length);
    if (rest === "") return { chosen };
    if (rest.startsWith("; other: ")) {
      rest = rest.slice(2);
      break;
    }
    if (!rest.startsWith(', "')) return undefined;
    rest = rest.slice(2);
  }
  if (!rest.startsWith("other: ")) return undefined;
  const other = unquote(rest.slice("other: ".length));
  return other === undefined ? undefined : { chosen, other };
}

/** The numbers in `[12], [14]`. */
export const numbersIn = (list: string): number[] => Array.from(list.matchAll(/\[(\d+)\]/g), (each) => Number(each[1]));

/** An ordinary typed answer can contain arrows or numbers too. Require the whole answerOfQuestions format. */
function readAnswers(text: string): QuestionAnswer[] | undefined {
  if (!text.startsWith("1. ")) return undefined;
  const answers: QuestionAnswer[] = [];
  for (const line of text.split("\n")) {
    const match = /^(\d+)\. (.+?) → ((?:"|other: "|\(no answer\)).*)$/.exec(line);
    if (!match || match[1] !== String(answers.length + 1) || answers.length >= MAX_TASK_WAITING_QUESTIONS) return undefined;
    const pick = readPick(match[3]!);
    if (!pick) return undefined;
    answers.push({ question: match[2]!, ...pick });
  }
  return answers;
}

/** Only the server's fixed start and end delimit a reply. A note can itself contain status changes. */
export function parseTaskWait(content: string, previous?: TaskWait): TaskWait | undefined {
  const ending = ENDS.find(([words]) => content.endsWith(words));
  if (ending) {
    const lead = content.slice(0, -ending[0].length);
    const reply = /^(answered(?= \[|: )|approved|declined)(?: \[(\d+)\])?(?=$|: | \(|\n\n)/.exec(lead);
    const verb = reply?.[1];
    if (reply && verb) {
      const after = { ...ending[1], ...(reply[2] ? { replyTo: Number(reply[2]) } : {}) };
      const said = lead.slice(reply[0].length);
      if (verb === "answered") {
        if (!said.startsWith(": ")) return undefined;
        const text = said.slice(2);
        // Read from the event alone, so it shows as a discussion however far it is from the request, or on another page.
        const discussed = readDiscussed(text);
        if (discussed) return { kind: "discussed", action: "wants to discuss it first, not approved", ...after, text: discussed.words };
        const answers = readAnswers(text);
        return { kind: "answered", action: "answered", ...after, text: answers ? "" : text, answers };
      }
      const kind = verb === "approved" ? "approved" : "declined";
      let text = said.replace(/^: /, "").trim();
      // Only remove a repeated request when it is directly above the decision. Keep notes and action outcomes.
      if (previous?.kind === "approval" && text.startsWith(previous.text)) {
        const rest = text.slice(previous.text.length);
        if (rest === "" || rest.startsWith(" (") || rest.startsWith("\n\n")) {
          text = rest.trim();
          // Only an isolated note has an unambiguous closing parenthesis. Preserve compound outcomes verbatim.
          text = /^\((?:note|reason): (.+)\)$/.exec(text)?.[1] ?? text;
        }
      }
      return { kind, action: kind, ...after, text };
    }
  }

  const request = REQUEST.exec(content);
  if (!request) return undefined;
  const [, givenTo, entered, ended, also, what, whom] = request;
  const handedOn = `${givenTo ? `gave it to ${givenTo} and ` : ""}${also ?? ""}`;
  const transition = entered ? { from: "in progress", to: "waiting" } : undefined;
  const text = content.slice(request[0].length).replace(/^: /, "");
  if (what === "something outside Pier") return { kind: "external", action: `${handedOn}waited on something outside Pier`, transition, text };
  const asked = `${handedOn}${whom ? `asked ${whom}` : "asked"}`;
  const named = { ...(whom ? { whom: whom.slice(1) } : {}), ...(also ? { also: true as const } : {}), ...(ended ? { ends: numbersIn(ended) } : {}) };
  if (what === "a person's approval") return { kind: "approval", action: `${asked} for approval`, ...named, transition, text };
  const marker = text.lastIndexOf(CARD);
  const questions = marker < 0 ? undefined : readQuestions(text.slice(marker + CARD.length));
  if (!questions) return { kind: "answer", action: `${asked} for an answer`, ...named, transition, text };
  const count = questions.length === 1 ? "1 question" : `${questions.length} questions`;
  return { kind: "answer", action: `${asked} ${count}`, ...named, transition, text: text.slice(0, marker), questions };
}
