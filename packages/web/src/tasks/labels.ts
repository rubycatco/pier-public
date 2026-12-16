/**
 * A Task's labels on its page (T-898, D-169 A2): shown, and changed through `PATCH /api/tasks/:ref`. `outcome=D-n`,
 * the Doc whose work the Task is part of (T-593), comes first and is what the page offers to set; other labels are
 * free `name=value` text, offered less, so the page does not invite labels nobody keeps up. Nothing here checks what
 * a label means: the server keeps only their form.
 */

import { MAX_TASK_LABEL_VALUE_LENGTH, OUTCOME_LABEL, outcomeOf, TASK_LABEL_NAME_PATTERN } from "@pier/shared/protocol";

export interface ShownLabels {
  /** The Doc the Task is part of, as `D-12`. */
  readonly outcome: string | undefined;
  /** The rest by name, an `outcome` that names no Doc among them. */
  readonly others: readonly { readonly name: string; readonly value: string }[];
}

export function shownLabels(labels: Readonly<Record<string, string>>): ShownLabels {
  const outcome = outcomeOf(labels);
  const others = Object.entries(labels)
    .filter(([name]) => outcome === undefined || name !== OUTCOME_LABEL)
    .map(([name, value]) => ({ name, value }))
    .toSorted((a, b) => a.name.localeCompare(b.name));
  return { outcome, others };
}

/**
 * The Doc typed or picked: `D-166`, `d166`, `166`, or a suggestion `D-166 Tana`. Undefined when it names none, so
 * nothing is sent.
 */
export function outcomeFromInput(text: string): string | undefined {
  const match = /^\s*(?:d-?)?([1-9]\d{0,14})(?:\s|$)/i.exec(text);
  return match === null ? undefined : `D-${match[1]}`;
}

/** How a Doc is offered in the picker; `outcomeFromInput` reads its number back. */
export const docSuggestion = (doc: { readonly ref: string; readonly title: string }): string => `${doc.ref} ${doc.title}`;

export type LabelInput = { readonly ok: true; readonly name: string; readonly value: string } | { readonly ok: false; readonly message: string };

/** `name=value` typed into the free label field, or why the server would refuse it. */
export function labelFromInput(text: string): LabelInput {
  const at = text.indexOf("=");
  if (at === -1) return { ok: false, message: "Write a label as name=value." };
  const name = text.slice(0, at).trim();
  const value = text.slice(at + 1).trim();
  if (!TASK_LABEL_NAME_PATTERN.test(name)) {
    return { ok: false, message: "A label name is lower-case letters, digits, '_', '.' and '-', up to 40 of them." };
  }
  if (value === "") return { ok: false, message: `Give ${name} a value.` };
  if (value.length > MAX_TASK_LABEL_VALUE_LENGTH) return { ok: false, message: `A label value is at most ${MAX_TASK_LABEL_VALUE_LENGTH} characters.` };
  if (name === OUTCOME_LABEL && outcomeOf({ [name]: value }) === undefined) {
    return { ok: false, message: "outcome names a Doc, such as outcome=D-12." };
  }
  return { ok: true, name, value };
}
