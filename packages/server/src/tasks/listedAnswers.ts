/**
 * A question to a person that lists the answers to pick from in its text, but offers no buttons (T-697). On a phone
 * the person then sees one "Answer…" button and must type "A". `pier task block --on answer` with no `--option` and
 * no `--question` is refused when its reason reads like that, the way a long message without a TL;DR is (tldr.ts).
 *
 * Measured on 272 questions agents asked the owner from 2026-12-06 to 12-14: the rules below found the 46 that listed
 * answers, 35 of them without buttons. Each rule needs a reply word or a choice nearby, so that an open question is
 * not refused for naming two things: "合并后回「merged」，我再更新「变更日志」", "请回复 1/3 那天的工单号", or
 * background written as `A：…` / `B：…` lines.
 */

/** Words that ask for a reply, Chinese and English. "改回", "返回" and the like are not. */
const REPLY = String.raw`(?<![改返撤收退])(?:回复|回答|答复|回|答|请选|选|勾选|reply(?:\s+with)?|answer(?:\s+with)?|respond(?:\s+with)?|pick|choose)`;
/** A label to reply with: A, B2, 3, yes, no. */
const LABEL = String.raw`(?:[a-z]\d?|[1-9]|yes|no)(?![a-z0-9])`;
/** What a label may carry after it: "A（推荐）", "R0 (do nothing)". */
const LABEL_NOTE = String.raw`(?:\s*[（(][^)）\n]{0,20}[)）])?`;
const SEPARATOR = String.raw`\s*(?:[、,，/／]|或者|或|还是|\bor\b)\s*`;

/** "回 A、B 或 C", "选 R0 还是 R1", "回复 1、2 或 3", "Pick A, B or C", "Reply yes/no". */
const REPLY_LABELS = new RegExp(
  String.raw`${REPLY}\s*[:：]?\s*(${LABEL}${LABEL_NOTE}(?:${SEPARATOR}(?:${REPLY}\s*)?${LABEL}${LABEL_NOTE})+)`,
  "giu",
);
/** "回要做的编号（D1/D2/E1/E2）", "勾选要做的项（A1/A2/A3）": a reply word, then labels such as D1 within the sentence. */
const NUMBERED_ITEMS = new RegExp(String.raw`(?:${REPLY}|编号)[^\n。.!?！？]{0,10}?[（(:：]?\s*[a-z]\d(?:${SEPARATOR}[a-z]\d)+`, "iu");
/** Lines labelled as choices: "A：", "A（推荐）：", "- **B**.", "方案 C：", "Option A)". */
const CHOICE_LINE =
  /^\s*(?:[-*+]\s+)?(?:\*\*|__)?\s*(?:(?:方案|选项|option|plan|choice)\s*)?[（(【[]?([a-f])(?![a-z0-9])[)）】\]]?(?:\*\*|__)?\s*(?:[（(][^)）\n]{0,20}[)）])?\s*(?:\*\*|__)?\s*[:：.、)）]/iu;
/** Labelled lines are choices only where the text asks for one. */
const ASKS_TO_CHOOSE = /选|挑|哪一?[种个版项条]|方案|which|choose|pick|prefer|option/iu;
/** A short quoted reply: 「merged」, 『另开』, "continue", 'A'. */
const QUOTED = /「([^」\n]{1,24})」|『([^』\n]{1,24})』|“([^”\n]{1,24})”|‘([^’\n]{1,24})’|"([^"\n]{1,24})"|'([^'\n]{1,24})'/gu;
const REPLY_RIGHT_BEFORE = new RegExp(`${REPLY}\\s*[:：]?\\s*$`, "iu");
/** Between two quoted replies, an "or" and a few words: 「merged」，或回复「merge it」. Commas alone are not an "or". */
const OR_BETWEEN = /^(?:[^\n「『“‘"']{0,24}(?:或|还是|\bor\b)[^\n「『“‘"']{0,24}|\s*)$/iu;

/** The labels in "A、B 或 C": how many, and whether they are numbers joined only by "/", like a date. */
function looksLikeChoices(labels: string): boolean {
  const parts = labels.split(new RegExp(SEPARATOR, "iu")).map((part) => part.replace(/[（(].*$/u, "").trim());
  const onlySlashes = !/[、,，]|或|还是|\bor\b/iu.test(labels);
  if (onlySlashes && parts.every((part) => /^\d$/u.test(part))) return parts.length >= 3;
  return new Set(parts.map((part) => part.toLowerCase())).size >= 2;
}

/** The distinct quoted replies the text asks for: each after a reply word, or after another one and an "or". */
function quotedReplies(text: string): string[] {
  const replies: string[] = [];
  let previousEnd: number | undefined;
  for (const match of text.matchAll(QUOTED)) {
    const word = match.slice(1).find((group) => group !== undefined) ?? "";
    const start = match.index;
    const isReply =
      REPLY_RIGHT_BEFORE.test(text.slice(Math.max(0, start - 12), start)) ||
      (previousEnd !== undefined && OR_BETWEEN.test(text.slice(previousEnd, start)));
    previousEnd = isReply ? start + match[0].length : undefined;
    if (isReply && !replies.includes(word)) replies.push(word);
  }
  return replies;
}

/**
 * Where the text lists answers for a person to pick from, the words that show it, such as "回 A、B 或 C"; else
 * undefined.
 */
export function listedAnswers(text: string): string | undefined {
  for (const match of text.matchAll(REPLY_LABELS)) {
    if (looksLikeChoices(match[1] ?? "")) return match[0].trim();
  }
  const numbered = NUMBERED_ITEMS.exec(text);
  if (numbered !== null) return numbered[0].trim();
  const quoted = quotedReplies(text);
  if (quoted.length >= 2) return quoted.map((word) => `"${word}"`).join(" / ");
  const lines = text.split("\n").filter((line) => CHOICE_LINE.test(line));
  const letters = new Set(lines.map((line) => CHOICE_LINE.exec(line)?.[1]?.toUpperCase()));
  if (letters.has("A") && letters.has("B") && ASKS_TO_CHOOSE.test(text)) return lines.map((line) => line.trim().slice(0, 12)).join(" / ");
  return undefined;
}

/** Why the server refuses such a question, and how to ask it with buttons: written for the agent that asked. */
export function listedAnswersRefusal(ref: string, found: string): string {
  return [
    `This asks a person to pick among answers written in its text (${JSON.stringify(found)}) but offers no buttons, so on a phone they must type it. Give each answer as an --option, one tap each; "Other…" still lets them write their own:`,
    `  pier task block ${ref} --on answer --reason "Which layout for the DM list? Sketches in ${ref}:5." --option "A: list unread DMs only" --detail "the rest fold into one line" --option "B: …" --option "C: …"`,
    `A --detail after an --option is one short line. To show a screenshot, table or sketch with the choice, ask it as a --question and put the Markdown in a --detail right after the --question. Several things to decide at once: one --question each, followed by its --option lines (--multi to allow several).`,
    `If the reply is open, such as a number, a link or what to change, ask without listing answers to pick from.`,
  ].join("\n");
}

/**
 * The words of an answer that says a merge has happened: "已合并", "我已合并", "现在合并了", "合了", "已手动合并", "merged".
 * Not "合并", "merge it" or "已合并的 PR", which ask for something or name something.
 */
const MERGED =
  String.raw`(?:(?:我|都|现在|全部|两个)*` +
  String.raw`(?:已经?(?:都|全部|手动|自己)*合(?:并|入|好|完)?了?|合(?:并|入)?(?:了|好了|完了))(?![\p{L}\p{N}])` +
  String.raw`|(?:(?:i(?:'ve|\s+have)?|it(?:'s|\s+is)|both|all)\s+)?merged(?![\p{L}\p{N}]|\s+(?!(?:and|but|it)\b)\p{L}))`;
const MERGED_OPTION = new RegExp(String.raw`^\s*${MERGED}`, "iu");
/**
 * Right before a reply word: no such answer is wanted. A few words may come between, as in "不用再回「已合并」", and the
 * start of the reply word itself, so that "不用回答" is not read from its "答" on.
 */
const NOT_WANTED = String.raw`(?:不用|无需|不必|不要|无须)[^\s\p{P}就后]{0,6}|(?:no need to|do not|don't|never) `;
/** "合并后回「merged」", "回一句「已合并」", "answer 'merged' once it is in"; not "不用回复「已合并」". */
const MERGED_REPLY = new RegExp(
  String.raw`(?<!${NOT_WANTED})(?:${REPLY}|点)(?:一[句声下])?\s*[:：]?\s*[「『“‘"']?\s*${MERGED}`,
  "iu",
);

/**
 * Where a question to a person offers "it is merged" as an answer, the words that show it; else undefined (T-1710).
 * Pier sees the merge itself and wakes whoever has the Task, and the answer can be wrong: of the 68 questions that
 * offered it in the week to 2026-12-23, 5 were answered so with the pull request still open. A merge is asked for as
 * an approval, and the agent merges. Checked with buttons too, unlike the answers listed above. Replayed on the 783
 * questions of 2026-12-06 to 12-23: 132 found, none of them about anything but a merge.
 */
export function mergedAnswer(text: string, options: readonly string[]): string | undefined {
  const option = options.find((each) => MERGED_OPTION.test(each));
  if (option !== undefined) return option;
  for (const each of [text, ...options]) {
    const found = MERGED_REPLY.exec(each);
    if (found !== null) return found[0].trim();
  }
  return undefined;
}

/** `pier task block` that asks the owner to let the agent merge: in the refusal below and in that of `done`. */
export const askToMerge = (ref: string, prs: string, them = "it"): string =>
  `  pier task block ${ref} --on approval --reason "May I merge ${prs}? Approve and I merge ${them}." --approve-option "Merge now" --decline-option "Not yet"`;

/** Why the server refuses such a question, and how to ask instead: written for the agent that asked. */
export function mergedAnswerRefusal(ref: string, found: string): string {
  return [
    `This asks a person to merge and then say so (${JSON.stringify(found)}). Nobody needs to: Pier wakes you here when the Task's pull request is merged. Ask for a yes, and merge it yourself once approved:`,
    askToMerge(ref, "PR #81 (<link>)"),
    `A real choice, such as merging now or adding screenshots first, can stay a question: leave out the answer that says it is merged.`,
  ].join("\n");
}
