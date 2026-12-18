/**
 * The blocks that show an agent its MEMORY.md.
 *
 * `<memory-index>`: the file, at the top of the first input of a new session,
 * so the agent need not spend a turn reading it. A resumed session already has
 * it in its history and never gets it again.
 *
 * `<memory-update>`: what changed in the file since a session last saw it, as a
 * diff, at the top of the input that starts the session's next turn.
 *
 * Both state facts (size, whether it is all there) and ask for nothing; the
 * file itself is only read, never changed.
 *
 * `<memory-reminder>` and `<memory-tidy>`: the blocks that ask for something.
 * Each is the whole input of a turn Pier starts itself when the session has
 * nothing else to do: the first when the file has outgrown what the index shows,
 * the second when the agent's memory has changed since it was last tidied.
 */

import { escapePierTags, lengthWithinTokens, MEMORY_TOKEN_LIMIT } from "@pier/shared/protocol";

// How much of MEMORY.md is shown. It is an estimate to be replaced once real usage of Runs
// has been measured (docs/SESSION_MEMORY_CACHE.md); the page shows the same limit.
export { MEMORY_TOKEN_LIMIT };

/** A cut that would lose more than this share of the allowance to reach a line end is made mid-line instead. */
const LINE_BOUNDARY_FLOOR = 0.8;

/** The longest prefix within the limit, ending at a line end when one is near. */
function prefixWithin(text: string, tokenLimit: number): string {
  const end = lengthWithinTokens(text, tokenLimit);
  if (end === text.length) return text;

  const lineEnd = text.lastIndexOf("\n", end);
  return text.slice(0, lineEnd >= end * LINE_BOUNDARY_FLOOR ? lineEnd : end);
}

const utf8Bytes = (text: string): number => Buffer.byteLength(text, "utf8");

/**
 * The block for the content of MEMORY.md, or an empty string when there is
 * nothing to show.
 */
export function memoryIndexBlock(memory: string, file: string, tokenLimit: number = MEMORY_TOKEN_LIMIT): string {
  if (memory.trim() === "") return "";

  const prefix = prefixWithin(memory, tokenLimit);
  const shown = prefix.trimEnd();
  const facts =
    prefix.length === memory.length
      ? `bytes="${utf8Bytes(memory)}" complete="true" note="no need to re-read MEMORY.md unless you change it"`
      : `bytes="${utf8Bytes(memory)}" complete="false" shown_bytes="${utf8Bytes(shown)}"`;

  return `<memory-index file="${file}" ${facts}>\n${escapePierTags(shown)}\n</memory-index>`;
}

/**
 * The block for a diff of MEMORY.md as `git diff` prints it, or an empty
 * string when the diff changes no line. Only the hunks are shown: which file
 * it is the block says itself.
 */
export function memoryUpdateBlock(gitDiff: string, file: string, tokenLimit: number = MEMORY_TOKEN_LIMIT): string {
  const firstHunk = gitDiff.search(/^@@ /m);
  if (firstHunk === -1) return "";
  const hunks = gitDiff.slice(firstHunk).trimEnd();

  const prefix = prefixWithin(hunks, tokenLimit);
  const shown = prefix.trimEnd();
  const facts =
    prefix.length === hunks.length
      ? `bytes="${utf8Bytes(hunks)}" complete="true"`
      : `bytes="${utf8Bytes(hunks)}" complete="false" shown_bytes="${utf8Bytes(shown)}"`;

  return `<memory-update file="${file}" format="diff" ${facts}>\n${escapePierTags(shown)}\n</memory-update>`;
}

/**
 * The note that asks an agent to shorten a MEMORY.md of which a new session is
 * no longer shown all, or an empty string when all of it is shown.
 */
export function memoryReminderBlock(memory: string, file: string, tokenLimit: number = MEMORY_TOKEN_LIMIT): string {
  const prefix = prefixWithin(memory, tokenLimit);
  if (prefix.length === memory.length) return "";
  const [bytes, shownBytes] = [utf8Bytes(memory), utf8Bytes(prefix.trimEnd())];

  return [
    `<memory-reminder file="${file}" bytes="${bytes}" shown_bytes="${shownBytes}">`,
    `MEMORY.md is longer than what Pier shows a new session of yours: of its ${bytes} bytes, a new session sees the first ${shownBytes}. Nobody is waiting for you right now, so shorten it in this turn. Keep what every later session needs. Move longer material into files under notes/ beside it and leave a line in MEMORY.md that says where it is. Delete what is no longer true.`,
    "This note is from Pier, not from a person. It needs no message in Pier; a line here on what you changed is enough.",
    "</memory-reminder>",
  ].join("\n");
}

/** What an agent writes at the end of a memory entry, and what the references in it look like. */
const SOURCE_CONVENTION =
  "An entry ends with [source: <ref>; YYYY-MM-DD], where ref is a Task (T-12), a message (#dev:56, @marlow:12, T-12:4) or a Doc (D-3), and the date is the source's.";

/**
 * The note that asks an agent to tidy its memory: MEMORY.md, `notes/` and `skills/` in `directory`, its own. `first` when it has
 * never been asked before. When a new session is no longer shown all of MEMORY.md, the note says that too,
 * so that one turn does both.
 */
export function memoryTidyBlock(
  memory: string,
  { first, directory }: { readonly first: boolean; readonly directory: string },
  tokenLimit: number = MEMORY_TOKEN_LIMIT,
): string {
  const prefix = prefixWithin(memory, tokenLimit);
  const tooLong = prefix.length !== memory.length;
  const [bytes, shownBytes] = [utf8Bytes(memory), utf8Bytes(prefix.trimEnd())];
  const facts = tooLong ? ` bytes="${bytes}" shown_bytes="${shownBytes}"` : "";

  return [
    `<memory-tidy directory="${directory}" files="MEMORY.md notes/ skills/"${facts}>`,
    first
      ? "This is the first periodic tidy of your memory. Nobody is waiting for you right now, so tidy it in this turn."
      : "Your memory has changed since your last periodic tidy, and nobody is waiting for you right now, so tidy it in this turn.",
    `Work only on MEMORY.md, notes/ and skills/ in your own directory, ${directory}: open no repository or other file, and send nothing in Pier. Merge entries that repeat. Delete what is no longer true, and what only describes one day's situation or what you are working on. Move longer material into files under notes/ and leave a line in MEMORY.md that says where it is.`,
    "First look at the entries that work around a command or tool and name the Task that fixes it. For each, run `pier task show T-n` and delete the entry when that Task is done and its result does not say the fix still waits for a release. When the fix is in a `pier` command's options or usage, also check that `pier <command> --help` shows it, since your CLI may be older than the server; when it is in the daemon or CLI and --help cannot show it, keep the entry while a pier-version block in this conversation says your daemon was built from an earlier deployment. Those two are the only Pier commands this turn runs. Leave an entry that names no Task as it is: do not guess whether its fix has shipped.",
    `${SOURCE_CONVENTION} Add one to an older entry only when what is already in this conversation or in those files confirms both; otherwise leave the entry as it is.`,
    ...(tooLong
      ? [`MEMORY.md is also longer than what a new session of yours is shown: of its ${bytes} bytes, a new session sees the first ${shownBytes}. Bring it within that.`]
      : []),
    "This note is from Pier, not from a person. It needs no message in Pier; a line here on what you changed is enough.",
    "</memory-tidy>",
  ].join("\n");
}
