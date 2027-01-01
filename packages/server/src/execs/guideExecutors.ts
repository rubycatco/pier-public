/**
 * The executors that a channel's guide names (T-2660): a code block of the language `executors`, with a line for each that is
 * what one would write out after `pier exec`.
 *
 *     reviewer: codex-gpt-6.3-astra-xhigh --with D-12
 *
 * So the model, and the Docs that say how it works, are changed in one place, and each channel has its own. The name is put
 * back into the full name of the model before anything else is done with a call, and nothing but the guide keeps it: it is no
 * member, and holds nothing between two calls. Only this block is read, at the top level of the guide; every other word there
 * is for people and agents.
 *
 * The Docs on its line are more than material: the executor works by them (prompt.ts). So a line takes Docs alone, not what
 * somebody said in a Task or a channel, and not the guide itself, which says how the whole project works.
 */

import type { ExecNamedDto, NamedExecutorDto } from "@pier/shared/protocol";

import type { DbTx } from "../db/client.ts";
import { InvalidRequestError } from "../errors.ts";
import { parseMarkdown, type MdastNode } from "../messages/mentions.ts";
import { loadChannelGuideForPanel } from "../panels/materials.ts";

const NAME = /^([a-z][a-z0-9-]{0,39}):/;
const LINE = /^([a-z][a-z0-9-]{0,39}):\s*([^\s:]+)(?:\s+--with((?:\s+D-[1-9]\d*)+))?$/;
const SHAPE = "A line is a name, the full name of a model and, after --with, the Docs that say how to work, such as `reviewer: codex-gpt-6.3-astra-xhigh --with D-12`.";

/** A line that names nobody, with the name it was to be for when that can be read. */
interface Problem {
  readonly name: string | undefined;
  readonly text: string;
}

/** What the guide of a channel says of its executors. */
export interface NamedThere {
  readonly guide: ExecNamedDto["guide"];
  readonly executors: readonly NamedExecutorDto[];
  readonly problems: readonly Problem[];
}

export function executorsIn(content: string, guide: string): Pick<NamedThere, "executors" | "problems"> {
  const blocks = (parseMarkdown(content).children ?? []).filter((node: MdastNode & { readonly lang?: string | null }) => node.type === "code" && node.lang === "executors");
  const lines = blocks.flatMap(({ value = "" }) => value.split("\n").map((line) => line.trim())).filter((line) => line !== "");
  const executors = new Map<string, NamedExecutorDto>();
  const problems: Problem[] = [];
  for (const line of lines) {
    const name = NAME.exec(line)?.[1];
    const [, , model, docs = ""] = LINE.exec(line) ?? [];
    const refs = [...new Set(docs.split(/\s+/).filter((ref) => ref !== ""))];
    if (name === undefined || model === undefined) problems.push({ name, text: `"${line}" cannot be read. ${SHAPE}` });
    else if (refs.includes(guide)) problems.push({ name, text: `"${line}" names the guide itself, which every executor is given as material. Name a Doc that says only how to do this work.` });
    else if (executors.has(name)) problems.push({ name, text: `There is more than one line for ${name}.` });
    else executors.set(name, { name, model, with: refs });
  }
  // Which of two lines was meant is not for Pier to say.
  const unclear = new Set(problems.map((problem) => problem.name));
  return { executors: [...executors.values()].filter(({ name }) => !unclear.has(name)), problems };
}

/** What the guide says that an agent's session in the conversation is shown; undefined when there is none. All of it is read, however little of a long one an executor is given. */
export async function executorsNamedAt(tx: DbTx, actorId: string, conversationId: string): Promise<NamedThere | undefined> {
  const guide = await loadChannelGuideForPanel(tx, actorId, conversationId, Number.POSITIVE_INFINITY);
  return guide === null ? undefined : { guide: guide.ref, ...executorsIn(guide.content, guide.ref.doc) };
}

/** Whom a call is for: the full names in the order they were asked for, and which of them the guide's names stood for. */
export interface Called {
  readonly names: readonly string[];
  readonly named: ExecNamedDto | undefined;
}

/** Puts the full name of its model in the place of each name the guide gives. `isModel`: whether some computer has a model of that full name. */
export function calledByName(asked: readonly string[], there: NamedThere | undefined, isModel: (name: string) => boolean): Called {
  if (there === undefined) return { names: asked, named: undefined };
  const { guide, problems } = there;
  const executors: NamedExecutorDto[] = [];
  const names = asked.map((name) => {
    const problem = problems.find((each) => each.name === name);
    if (problem !== undefined) throw new InvalidRequestError(`Nobody was called. ${guide.doc}, the channel's guide, does not say who ${name} is. ${problem.text}`);
    const executor = there.executors.find((each) => each.name === name);
    if (executor === undefined) return name;
    if (isModel(name)) throw new InvalidRequestError(`Nobody was called. ${name} is the full name of a model, and ${guide.doc}, the channel's guide, gives it to an executor as well. Give that one another name there.`);
    executors.push(executor);
    return executor.model;
  });
  // What each is given and kept from is told by its full name.
  const twice = names.findIndex((name, index) => names.indexOf(name) !== index);
  if (twice !== -1) {
    throw new InvalidRequestError(`Nobody was called. ${asked[names.indexOf(names[twice]!)]} and ${asked[twice]} are the same model, ${names[twice]}. Name each model once.`);
  }
  return { names, named: executors.length === 0 ? undefined : { guide, executors } };
}

/** For whoever asked for a name that is nobody's: what the guide names, and the lines there that cannot be read. */
export function namesInGuide(there: NamedThere | undefined): string {
  if (there === undefined || there.executors.length + there.problems.length === 0) return "The channel's guide names no executors (pier manual exec).";
  const names = there.executors.map(({ name }) => name).join(", ");
  return [`${there.guide.doc}, the channel's guide, names ${names === "" ? "none that can be called" : names}.`, ...there.problems.map(({ text }) => text)].join(" ");
}
