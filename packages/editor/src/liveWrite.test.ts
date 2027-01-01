import { defaultKeymap, history, undo } from "@codemirror/commands";
import { EditorSelection, EditorState, Text, Transaction, type SelectionRange, type TransactionSpec } from "@codemirror/state";
import { Direction, EditorView, keymap } from "@codemirror/view";
import { describe, expect, it } from "vitest";

import { outlineKeys } from "./docOutlineEdit.ts";
import { liveKeys, liveSpan } from "./liveDoc.ts";
import { rowCells } from "./liveLine.ts";
import { joinsRoom, wordsTaken } from "./liveHalves.ts";
import { liveMarks, outsideMarks } from "./liveMarks.ts";
import { formatWords, liveWriting, offerBlocks, pasteWords, putInCell, writeUnder, type Format } from "./liveWrite.ts";
import { parseDoc, type MdastNode } from "./passages.ts";

/** An editor without a page, with all its keys. `¦` stands for the cursor, and a second one for the other end of the selection. */
class Writer {
  state: EditorState;
  /** Made as an EditorView, so that CodeMirror's own commands take it for one. */
  readonly view: EditorView;
  constructor(marked: string, readOnly = false) {
    const [before = "", inside, after] = marked.split("¦");
    const text = `${before}${inside ?? ""}${after ?? ""}`;
    const selection = EditorSelection.single(before.length, after === undefined ? before.length : before.length + inside!.length);
    const state = EditorState.create({
      doc: Text.of(text.split("\n")),
      selection,
      extensions: [
        EditorState.lineSeparator.of("\n"), EditorState.readOnly.of(readOnly),
        liveSpan, liveMarks, liveWriting, outlineKeys, liveKeys, history({ joinToEvent: joinsRoom }), keymap.of([...defaultKeymap]),
      ],
    });
    this.state = outsideMarks(state);
    this.view = Object.create(EditorView.prototype, {
      state: { get: () => this.state },
      composing: { value: false },
      dispatch: { value: (...specs: [Transaction] | TransactionSpec[]) => { this.state = specs[0] instanceof Transaction ? specs[0].state : this.state.update(...(specs as TransactionSpec[])).state; } },
      focus: { value: () => undefined },
      lineBlockAt: { value: (at: number) => this.state.doc.lineAt(at) },
      textDirectionAt: { value: () => Direction.LTR },
      moveByChar: { value: (range: SelectionRange, forward: boolean) =>
        EditorSelection.cursor(Math.max(0, Math.min(this.state.doc.length, range.head + (forward ? 1 : -1)))) },
      moveVertically: { value: (range: SelectionRange, forward: boolean) => EditorSelection.cursor(forward ? this.state.doc.length : 0, range.assoc) },
      coordsAtPos: { value: () => ({ top: 0, bottom: 10, left: 0, right: 0 }) },
      defaultLineHeight: { value: 20 },
      moveToLineBoundary: { value: (range: SelectionRange, forward: boolean) => {
        const line = this.state.doc.lineAt(range.head);
        return EditorSelection.cursor(forward ? line.to : line.from);
      } },
    }) as EditorView;
  }
  /** Presses a key: the first command that takes it has it, as in the page. */
  press(key: string, shift = false): boolean {
    return this.state.facet(keymap).flat().some((binding) => (binding.key === key || binding.mac === key) && (shift ? binding.shift : binding.run)?.(this.view) === true);
  }
  type(words: string): this {
    for (const letter of words) {
      const { from, to } = this.state.selection.main;
      const insert = () => this.state.update({ ...this.state.replaceSelection(letter), userEvent: "input.type" });
      if (!this.state.facet(EditorView.inputHandler).some((handle) => handle(this.view, from, to, letter, insert))) this.view.dispatch(insert());
    }
    return this;
  }
  /** Puts words over what is selected in one go, as a paste, a drop or a choice from a list does. */
  put(words: string, userEvent: string): this {
    if (userEvent !== "input.paste" || !pasteWords(this.view, words)) this.view.dispatch(this.state.update({ ...this.state.replaceSelection(words), userEvent }));
    return this;
  }
  get text(): string {
    const { from, to } = this.state.selection.main;
    const text = this.state.sliceDoc();
    return from === to ? `${text.slice(0, from)}¦${text.slice(from)}` : `${text.slice(0, from)}¦${text.slice(from, to)}¦${text.slice(to)}`;
  }
}

const after = (marked: string, act: (writer: Writer) => void): string => {
  const writer = new Writer(marked);
  act(writer);
  return writer.text;
};
const enter = (marked: string) => after(marked, (writer) => expect(writer.press("Enter")).toBe(true));
const back = (marked: string) => after(marked, (writer) => expect(writer.press("Backspace")).toBe(true));
const press = (marked: string, ...keys: string[]) => after(marked, (writer) => { for (const key of keys) writer.press(key); });
const tab = (marked: string, shift = false) => after(marked, (writer) => expect(writer.press("Tab", shift)).toBe(true));
/** How many marks a key would pass over at once, after this one with Shift. */
const passedOver = (marked: string, key: string): number => {
  const writer = new Writer(marked);
  writer.press(key, true);
  return writer.state.facet(EditorView.atomicRanges).reduce((sum, ranges) => sum + ranges(writer.view).size, 0);
};
const type = (marked: string, words: string) => after(marked, (writer) => void writer.type(words));
/** Milliseconds for a test that goes through hundreds of cases: under a second on a computer with nothing else to do. */
const SWEEP = 30_000;
const table = (head: string, row = "| c | d |") => `${head}\n| --- | --- |\n${row}`;
const format = (marked: string, ...what: Format[]) => after(marked, (writer) => { for (const each of what) formatWords(writer.view, each); });

describe("Enter", () => {
  it("begins a paragraph, since a single line break is not seen when it is read", () => {
    expect(enter("One¦ two")).toBe("One\n\n¦two");
    expect(enter("One¦\r\n\r\nTwo")).toBe("One\r\n\r\n¦\r\n\r\nTwo");
  });
  it("adds no more empty lines than are seen", () => {
    expect(enter("One\n\n¦")).toBe("One\n\n¦");
  });
  it("goes on with a list, a to-do unticked, and the next number", () => {
    expect(enter("- one¦")).toBe("- one\n- ¦");
    expect(enter("- [x] done¦ now")).toBe("- [x] done\n- [ ] ¦now");
    expect(enter("9. nine¦")).toBe("9. nine\n10. ¦");
  });
  it("leaves a list or a quote from an empty line of it, and nothing of the line", () => {
    expect(enter("- one\n- ¦")).toBe("- one\n\n¦");
    expect(enter("- one\n- [ ] ¦\n- two")).toBe("- one\n\n¦\n\n- two");
    expect(enter("> said\n>\n> ¦")).toBe("> said\n>\n\n¦");
  });
  it("leaves an item inside another for the one it is in", () => {
    expect(after("- a\n  - b¦", (writer) => { writer.press("Enter"); writer.press("Enter"); writer.type("c"); })).toBe("- a\n  - b\n- c¦");
    expect(enter("1. a\n   - [ ] ¦")).toBe("1. a\n2. ¦");
    expect(enter("  - b\n  - ¦")).toBe("  - b\n\n¦");
  });
  it("goes from a heading to the text under it, or makes room above it from before its first word", () => {
    expect(enter("## Name¦")).toBe("## Name\n\n¦");
    expect(enter("Before\n\n## ¦Name")).toBe("Before\n\n¦\n\n## Name");
  });
  it("closes the code it opens", () => {
    expect(enter("```ts¦")).toBe("```ts\n¦\n```");
    expect(enter("```¦\n\nBelow")).toBe("```\n¦\n```\n\nBelow");
    expect(enter("```ts¦\ncode\n```")).toBe("```ts\n¦\ncode\n```");
  });
  it("goes down a table, adds a row at its end, and leaves it from an empty last row", () => {
    const rows = "| a | b |\n| --- | --- |\n| c | d¦ |";
    const added = enter(rows);
    expect(added).toBe("| a | b |\n| --- | --- |\n| c | d |\n| ¦ |  |");
    expect(enter(added)).toBe("| a | b |\n| --- | --- |\n| c | d |\n\n¦");
    expect(enter("| a¦ | b |\n| --- | --- |\n| c | d |")).toBe("| a | b |\n| --- | --- |\n| ¦c | d |");
  });
});

describe("Backspace before the first word", () => {
  it("takes the mark away and leaves the words a paragraph of their own", () => {
    expect(back("## ¦Name")).toBe("¦Name");
    expect(back("- one\n- ¦two\n- three")).toBe("- one\n\n¦two\n\n- three");
  });
  it("lifts an item out of the one it is in", () => {
    expect(back("- a\n  - ¦b")).toBe("- a\n- ¦b");
    expect(back("1. a\n   - ¦")).toBe("1. a\n- ¦");
    expect(back("  - ¦b")).toBe("¦b");
  });
  it("is any other Backspace elsewhere", () => {
    expect(back("## Na¦me")).toBe("## N¦me");
  });
});

describe("Tab in an item with nothing in it yet", () => {
  it("puts it inside the one before it, and Shift-Tab takes it out again, with the others where they are", () => {
    expect(tab("- a\n- ¦")).toBe("- a\n  - ¦");
    expect(tab("- a\n  - ¦", true)).toBe("- a\n- ¦");
    expect(tab("- a\n  - b\n    - ¦", true)).toBe("- a\n  - b\n  - ¦");
    expect(tab("- [ ] a\n  - [x] b\n- [ ] ¦")).toBe("- [ ] a\n  - [x] b\n  - [ ] ¦");
    expect(tab("4. a\n5. ¦")).toBe("4. a\n   1. ¦");
    expect(tab("4. a\n   1. ¦", true)).toBe("4. a\n5. ¦");
  });
  it("leaves the first one where it is", () => {
    expect(press("Words\n\n- ¦", "Tab")).toBe("Words\n\n- ¦");
    expect(press("- a\n  - ¦", "Tab")).toBe("- a\n  - ¦");
  });
});

describe("Delete at the end of a line", () => {
  it("brings up the words of the next one, without the mark that is not shown", () => {
    expect(press("- a¦\n  - b", "Delete")).toBe("- a¦b");
    expect(press("> a¦\n> b", "Delete")).toBe("> a¦b");
  });
});

describe("A mark typed before the first word", () => {
  it("makes the line what it stands for, also with the keys of a Chinese input method", () => {
    expect(type("¦Name", "## ")).toBe("## ¦Name");
    expect(type("¦", "【】 买菜")).toBe("- [ ] 买菜¦");
    expect(type("¦", "1。 甲")).toBe("1. 甲¦");
  });
  it("takes the place of the mark that was there", () => {
    expect(type("- ¦one", "[] ")).toBe("- [ ] ¦one");
    expect(type("## ¦Name", "### ")).toBe("### ¦Name");
  });
  it("is text in code and in the middle of a line", () => {
    expect(type("```\n¦\n```", "# x")).toBe("```\n# x¦\n```");
    expect(type("a ¦", "# x")).toBe("a # x¦");
  });
  it("is text for a bar typed in a cell", () => {
    expect(type("| a¦ | b |\n| --- | --- |", "|")).toBe("| a\\|¦ | b |\n| --- | --- |");
  });
});

describe("Tab in a table", () => {
  it("goes through the cells, over the line under the head, and adds a row after the last", () => {
    expect(tab(table("| a¦ | b |", "| c | d |"))).toBe(table("| a | ¦b¦ |", "| c | d |"));
    expect(tab(table("| a | b¦ |", "| c | d |"))).toContain("| ¦c | d |");
    expect(tab(table("| a | b |", "| ¦c | d |"), true)).toBe(table("| a | ¦b¦ |", "| c | d |"));
    expect(tab(table("| a | b |", "| c | d¦ |"))).toContain("| c | d |\n| ¦");
  });
});

/** The words of every cell as the page reads them, row by row. */
const read = (text: string) => parseDoc(text).children!.map((node) => node.type === "table" ? node.children!.map((row) => row.children!.map((cell) => {
  const [first, last] = [cell.children?.[0], cell.children?.at(-1)];
  return first === undefined ? "" : text.slice(first.position!.start!.offset, last!.position!.end!.offset).replaceAll("\\|", "|");
})) : node.type);
/** The blocks of a Doc as the page reads them, a table with how many cells each row has. */
const shape = (text: string) => parseDoc(text).children!.map((node) => (node.type === "table" ? `table: ${node.children!.map((row) => row.children!.length).join()}` : node.type)).join("; ");

describe("What holds a table together", () => {
  it("is not deleted with what is written in it, whatever the key", () => {
    for (const key of ["Delete", "Mod-Delete", "Alt-Delete", "Ctrl-k"]) {
      expect(press(table("| a | b¦ |"), key, key)).toBe(table("| a | b¦ |"));
      expect(press(table("| a | b |", "| c¦ | d |"), key, key)).toBe(table("| a | b |", "| c¦ | d |"));
    }
    for (const key of ["Backspace", "Mod-Backspace", "Alt-Backspace"]) {
      expect(press(table("| ¦a | b |"), key, key)).toBe(table("| ¦a | b |"));
      expect(press(table("| a | b |", "| c | ¦d |"), key, key)).toBe(table("| a | b |", "| c | ¦d |"));
    }
  });
  it("ends what a key deletes of a word or a line", () => {
    expect(press(table("| a | b |", "| c | d d¦ |"), "Alt-Backspace", "Alt-Backspace", "Alt-Backspace")).toBe(table("| a | b |", "| c | ¦ |"));
    expect(press(table("| a | b¦ b |"), "Alt-Delete", "Alt-Delete")).toBe(table("| a | b¦ |"));
  });
  it("lets a cell have more than one word", () => {
    expect(type(table("| a¦ | b |"), " x y")).toBe(table("| a x y¦ | b |"));
    expect(type(table("| a | b |", "| c | ¦ |"), "x y")).toBe(table("| a | b |", "| c | x y¦ |"));
    expect(after(table("| a¦ | b |"), (writer) => writer.type(" ").press("Tab"))).toBe(table("| a  | ¦b¦ |"));
    expect(after(table("| a¦ | b |"), (writer) => writer.type(" ").press("Backspace"))).toBe(table("| a¦ | b |"));
  });
  it("stays while a cell with nothing in it is written in", () => {
    expect(type("|¦|a|\n| --- | --- |", "xy")).toBe("|xy¦|a|\n| --- | --- |");
    expect(press("|¦|a|\n| --- | --- |", "Delete", "Backspace")).toBe("|¦|a|\n| --- | --- |");
  });
  it("stays when words selected across cells are deleted, written over or pasted over", () => {
    expect(press(table("| a | b |", "| c¦c | d¦d |"), "Backspace")).toBe(table("| a | b |", "| c¦ | d |"));
    expect(after(table("| a | b |", "| c¦c | d¦d |"), (writer) => void writer.type("x"))).toBe(table("| a | b |", "| cx¦ | d |"));
    expect(after(table("| a¦ | b |"), (writer) => pasteWords(writer.view, "x | y\nz\n"))).toBe(table("| ax \\| y z¦ | b |"));
  });
  it.each([
    ["| ab¦ | c¦d |", "| abX¦ | d |", "| ab¦ | d |"],
    ["| a¦b | c¦d |", "| aX¦ | d |", "| a¦ | d |"],
    ["| ab¦ | cd¦ |", "| abX¦ |  |", "| ab¦ |  |"],
    ["|ab¦|c¦d|", "|abX¦|d|", "|ab¦|d|"],
    ["|¦|c¦d|", "|X¦|d|", "|¦|d|"],
    ["ab¦ | c¦d", "| abX¦ | d |", "| ab¦ | d |"],
    // The marks around words in either cell stay whole.
    ["| **ab**¦ | **c¦d** |", "| **ab**X¦ | **d** |", "| **ab**¦ | **d** |"],
    ["| **ab¦** | [c¦d](https://a.b) |", "| **ab**X¦ | [d](https://a.b) |", "| **ab**¦ | [d](https://a.b) |"],
    ["| ab¦ | **c d¦** |", "| abX¦ |  |", "| ab¦ |  |"],
    ["| ab¦ | **c¦ d** |", "| abX¦ |  **d** |", "| ab¦ |  **d** |"],
  ])("takes what is written over words of two cells into the first of them, at its very end too: %s", (row, written, deleted) => {
    // In the head, and in a row under it.
    for (const whole of [(line: string) => table(line), (line: string) => table("| m | n |", line)]) {
      for (const make of [() => new Writer(whole(row)), () => turned(whole(row))]) {
        const act = (then: (writer: Writer) => void): string => {
          const writer = make();
          then(writer);
          return writer.text;
        };
        expect(act((writer) => writer.type("X"))).toBe(whole(written));
        for (const event of ["input.paste", "input.type.compose.start", "input.complete"]) {
          // An input method is not done yet: the bars that a row lacks at its ends come later.
          if (event.includes("compose") && !row.startsWith("|")) continue;
          expect(act((writer) => writer.put("X", event))).toBe(whole(written));
        }
        expect(act((writer) => writer.type("XYZ"))).toBe(whole(written.replace("X", "XYZ")));
        expect(act((writer) => writer.put("x | y\nz\n", "input.paste"))).toBe(whole(written.replace("X", "x \\| y z")));
        expect(act((writer) => writer.press("Backspace"))).toBe(whole(deleted));
        // An input method has room made for it first. One undo takes back both.
        for (const events of [["input.type"], ["input.paste"], ["input.room", "input.type.compose.start", "input.type.compose"]]) {
          const writer = make();
          const { state } = writer;
          for (const event of events) writer.put(event === "input.room" ? "" : "X", event);
          undo(writer.view);
          expect([events, writer.state.sliceDoc(), writer.state.selection.main.toJSON()]).toEqual([events, state.sliceDoc(), state.selection.main.toJSON()]);
        }
      }
    }
  });
  it("is as it was before the last key after one undo, when only the next cell lost words to the key before", () => {
    const row = "| ab¦ | c¦d |";
    // Ctrl-O on a Mac puts in a line break, which a cell does not take. It is no input method.
    for (const next of [(writer: Writer) => writer.press("Backspace"), (writer: Writer) => writer.type("X"), (writer: Writer) => writer.put("X", "input.type.compose.start")]) {
      const writer = new Writer(table(row));
      expect(writer.press("Ctrl-o")).toBe(true);
      expect(writer.text).toBe(table("| ab¦ | d |"));
      next(writer);
      undo(writer.view);
      expect(writer.text).toBe(table("| ab¦ | d |"));
      undo(writer.view);
      expect(writer.text).toBe(table(row));
    }
    // Nor does what an input method made room for take in a key that writes nothing with it.
    const writer = new Writer(table(row)).put("", "input.room");
    writer.press("Backspace");
    undo(writer.view);
    expect(writer.text).toBe(table("| ab¦ | d |"));
  });
  it("is there after any key of the editor", () => {
    const doc = table("| a a | b b |", "| c c | d d |\n| e | f |");
    const keys = [...new Set(new Writer(doc).state.facet(keymap).flat().flatMap((binding) => [binding.key, binding.mac]))];
    const broken: string[] = [];
    for (const { index: at } of doc.matchAll(/(?<=\| )[a-f]| (?=\|\n|\|$| \|)|(?<= )[a-f](?= \|)/g)) {
      const writer = new Writer(`${doc.slice(0, at)}¦${doc.slice(at)}`);
      const { state } = writer;
      for (const key of keys) for (const shift of [false, true]) {
        if (key === undefined) continue;
        writer.state = state;
        try { writer.press(key, shift); } catch { continue; } // It asks where things are drawn, so it only moves the cursor.
        const [head, rule, ...rows] = writer.state.sliceDoc().split("\n").filter((line) => line !== "");
        if (rule !== "| --- | --- |" || [head!, ...rows].some((row) => rowCells(row).length !== 2)) broken.push(`${shift ? "Shift-" : ""}${key}: ${writer.text}`);
      }
    }
    expect([...new Set(broken)]).toEqual([]);
  }, SWEEP);
  it("has the cells it had, whatever is written over whatever is selected in a row", () => {
    const broken: string[] = [];
    let tried = 0;
    for (const text of ["| a b | c |\n| - | - |", "|a|b|\n|-|-|\n|c|d|", "a | b\n--- | ---\nc | d", "|| x\\|y |\n| - | - |\n|  | z |"]) {
      const row = text.split("\n").length === 2 ? 0 : text.lastIndexOf("\n") + 1;
      const end = row === 0 ? text.indexOf("\n") : text.length;
      const seen = new Set<string>();
      const [wanted, right] = [shape(text), new Set<string>()];
      const spans = [...new Set([0, row])].flatMap((start) => {
        const last = start === row ? end : text.indexOf("\n");
        return Array.from({ length: last - start + 1 }, (_a, a) => Array.from({ length: last - start - a + 1 }, (_b, b) => [start + a, start + a + b] as const)).flat();
      });
      for (const [a, b] of spans) {
        const at = a < b ? `${text.slice(0, a)}¦${text.slice(a, b)}¦${text.slice(b)}` : `${text.slice(0, a)}¦${text.slice(a)}`;
        const writer = new Writer(at);
        const { state, text: from } = writer;
        if (seen.has(from)) continue;
        seen.add(from);
        const ways: ((to: Writer) => unknown)[] = [
          ...["|", "\\", "x\\|y|z", "x\r\ny | z\n", "https://example.org/a|b"].flatMap((words) =>
            ["input.type", "input.paste"].map((event) => (to: Writer) => to.put(words, event))),
          (to) => putInCell(to.view, "[a | b.png](/x)"),
          (to) => to.press("Backspace"),
          (to) => to.press("Delete"),
          (to) => formatWords(to.view, "link"),
        ];
        for (const [index, way] of ways.entries()) {
          writer.state = state;
          way(writer);
          tried += 1;
          const now = writer.state.sliceDoc();
          // The first ten put words there: all of them, or nothing is done and nothing deleted either.
          if (index < 10 && now !== text && !now.includes(["|", "\\", "x\\|y\\|z", "x y \\| z", "https://example.org/a\\|b"][index >> 1]!)) broken.push(`${index} is gone from ${from} → ${writer.text}`);
          if (right.has(now)) continue;
          if (shape(now) === wanted) right.add(now);
          else broken.push(`${index} on ${from} → ${writer.text}`);
        }
      }
    }
    expect(broken.slice(0, 10)).toEqual([]);
    expect(tried).toBeGreaterThan(800);
  }, SWEEP);
  it("reads what is written in a cell back from it, whatever Markdown would make of it elsewhere", () => {
    const broken: unknown[] = [];
    for (const row of [(a: string, b: string) => `${a} | ${b}`, (a: string, b: string) => `| ${a} | ${b} |`, (a: string, b: string) => `|${a}|${b}|`, (a: string, b: string) => `${a} | ${b} |`]) {
      const words = [["Name", "Price"], ["Apple", "2"], ["Pear", "3"]];
      const lines = words.map(([a, b]) => row(a!, b!));
      const text = [lines[0], row("---", "---"), ...lines.slice(1)].join("\n");
      for (const [r, c] of [[0, 0], [0, 1], [1, 0], [1, 1]] as const) {
        const [left, right] = text.split(words[r]![c]!);
        const writer = new Writer(`${left}¦${words[r]![c]}¦${right}`);
        const { state } = writer;
        for (const put of ["-", "- x", "#", "# x", ">", "1. x", "+", "* x", "|", "x|y", "\\", "```", "---", "=", "<b>", "[ ] x", "    x"]) {
          const wanted = [words.map((each, at) => (at === r ? each.with(c, put.trim()) : each))];
          for (const pasted of /[|\\`]/.test(put) ? [false, true] : [false]) {
            writer.state = state;
            if (pasted) writer.put(put, "input.paste");
            else writer.type(put);
            const now = read(writer.state.sliceDoc());
            if (JSON.stringify(now) !== JSON.stringify(wanted)) broken.push([put, writer.text, now]);
          }
        }
      }
    }
    expect(broken.slice(0, 5)).toEqual([]);
  }, SWEEP);
  it("gets bars at its ends with the first change, and the cursor stays where it was", () => {
    expect(type("¦a¦ | b\n--- | ---", "-")).toBe("| -¦ | b |\n--- | ---");
    expect(type("a | b¦\n--- | ---", "c")).toBe("| a | bc¦ |\n--- | ---");
    expect(press("¦a¦ | b\n--- | ---", "Delete")).toBe("| ¦ | b |\n--- | ---");
    expect(format("a | ¦b¦\n--- | ---", "bold")).toBe("| a | **¦b¦** |\n--- | ---");
  });
  it("takes a bar as text, over what is selected too", () => {
    expect(type(table("| a | ¦b¦ |"), "|")).toBe(table("| a | \\|¦ |"));
    expect(type("|a¦|b|\n|-|-|", "\\")).toBe("|a\\¦ |b|\n|-|-|");
    expect(after(table("| a | ¦b¦ |"), (writer) => writer.put("https://example.org/a|b", "input.paste"))).toBe(table("| a | [b](https://example.org/a\\|b)¦ |"));
  });
  it("stays around a file put in it, and so does what is selected", () => {
    expect(after(table("| ¦a | b¦ |"), (writer) => putInCell(writer.view, "[file](/x)"))).toBe(table("| a | b[file](/x)¦ |"));
    expect(after("¦| a | b |\n| - | - |¦", (writer) => putInCell(writer.view, "[file](/x)"))).toBe("| a | b[file](/x)¦ |\n| - | - |");
  });
  it("goes when all of the Doc is pasted over, and what is pasted stays as it was", () => {
    expect(after("¦| a | b |\n| - | - |¦", (writer) => writer.put("## One\n\nTwo | Three", "input.paste"))).toBe("## One\n\nTwo | Three¦");
  });
  it("is the same when its lines begin or end with spaces", () => {
    for (const [first, last] of [["", " "], [" ", ""], ["   ", "  "]] as const) {
      const spaced = (rows: string) => rows.split("\n").map((line) => `${first}${line}${last}`).join("\n");
      const rows = table("| a | b |");
      for (const text of [spaced(rows), `One\n\n${spaced(rows)}\n\nTwo`, spaced(rows.replace(/^\| | \|$/gm, ""))]) {
        for (let at = text.indexOf(first + (text.includes("| a") ? "| a" : "a")); at <= text.length - (text.includes("Two") ? 5 : 0); at++) {
          const now = type(`${text.slice(0, at)}¦${text.slice(at)}`, "-").replace("¦", "");
          expect([at, shape(now)]).toEqual([at, shape(text)]);
          expect(now.replaceAll(/[-\s|]/g, "")).toBe(text.replaceAll(/[-\s|]/g, ""));
        }
        expect(shape(after(`¦${text}`, (writer) => putInCell(writer.view, "[x](/x)")))).toBe(shape(text));
      }
    }
  });
  it("takes a file in the cell the cursor is in when several rows are selected", () => {
    expect(after(table("| a¦ | b |", "| c c¦ | d |"), (writer) => putInCell(writer.view, "[file](/x)"))).toBe(table("| a | b |", "| c c[file](/x)¦ | d |"));
  });
  it("has all of a cell between Home and End, also when they select", () => {
    const end = (shift: boolean) => after(table("| ¦a a | b |"), (writer) => void writer.press("End", shift));
    expect([end(false), end(true)]).toEqual([table("| a a¦ | b |"), table("| ¦a a¦ | b |")]);
  });
  it("goes with the table when all of it is selected", () => {
    expect(after(`${table("| a¦ | b |")}\n\nEnd`, (writer) => { writer.press("Mod-a"); writer.type("x"); })).toBe("x¦");
  });
});

describe("A row added to a table", () => {
  it("is in it, whatever ends the lines and stands below", () => {
    const text = "| a | b |\r\n| --- | --- |\r\n| c | d¦ |\r\n\r\nEnd";
    expect(tab(text)).toBe("| a | b |\r\n| --- | --- |\r\n| c | d |\r\n| ¦ |  |\r\n\r\nEnd");
    expect(enter(tab(text))).toBe("| a | b |\r\n| --- | --- |\r\n| c | d |\r\n\r\n¦\r\n\r\nEnd");
  });
});

describe("While the text may not be changed", () => {
  it("no key changes it", () => {
    for (const marked of ["| a | b |\n| --- | --- |\n| c | d¦ |", "| a | b |\n| --- | --- |\n| c | d |\n| ¦ |  |", "- a\n  - ¦", "- ¦a", "```ts¦", "Na¦me"]) {
      for (const key of ["Tab", "Enter", "Backspace", "Delete", "Mod-b"]) {
        const writer = new Writer(marked, true);
        writer.press(key);
        expect(writer.state.sliceDoc(), key).toBe(marked.replace("¦", ""));
      }
    }
  });
});

describe("Selected words", () => {
  it("are marked where Markdown sees it: not around spaces, nor across items", () => {
    expect(format("a¦ word, ¦b", "bold")).toBe("a **¦word¦**, b");
    expect(format("- ¦one\n- two¦", "bold")).toBe("- **¦one**\n- **two¦**");
  });
  it("lose the mark the second time", () => {
    expect(format("a ¦word¦", "bold", "bold")).toBe("a ¦word¦");
    expect(format("a ¦word¦", "bold", "italic", "italic")).toBe("a **¦word¦**");
    expect(format("a ¦word¦", "italic", "bold", "italic")).toBe("a **¦word¦**");
    expect(format("a ¦**word**¦", "bold")).toBe("a ¦word¦");
    expect(format("a ¦**word**¦", "italic")).toBe("a *¦**word**¦*");
    expect(format("a ¦**word**¦", "italic", "italic")).toBe("a ¦**word**¦");
    expect(format("a ¦", "bold", "bold")).toBe("a ¦");
  });
  it.each(["bold", "italic", "code"] as const)("lose %s again on every line and in every cell that had it", (what) => {
    for (const text of ["- ¦one\n- two¦", "¦One.\n\n> Two\n\nthree¦", table("| ¦a | b¦ |"), `¦Words\n\n${table("| a | b |")}¦`, "¦ | A | B |\n | --- | --- |\n | C | D |¦", "- ¦one\n\n```\ncode\n```\n\nend¦"]) {
      const once = format(text, what);
      expect(shape(once.replaceAll("¦", ""))).toBe(shape(text.replaceAll("¦", "")));
      expect(once).not.toBe(text);
      expect(format(text, what, what).replaceAll("¦", "")).toBe(text.replaceAll("¦", ""));
    }
  });
  it("all get the mark when only some had it", () => {
    expect(format("- ¦one\n- **two**¦", "bold")).toBe("- **¦one**\n- **two¦**");
    expect(format(table("| ¦a | b¦ |"), "bold")).toBe(table("| **¦a** | **b¦** |"));
    expect(format("¦**A** 和 **B**¦", "bold")).toBe("**¦A 和 B¦**");
    expect(format("¦**A** 和 **B**¦", "bold", "bold")).toBe("¦A 和 B¦");
  });
  it("become a link, with the cursor where its address goes", () => {
    expect(format("see ¦here¦", "link")).toBe("see [here](¦)");
    expect(format("see ¦https://example.com¦", "link")).toBe("see [¦](https://example.com)");
    expect(format("¦one\n\ntwo¦", "link")).toBe("¦one\n\ntwo¦");
    expect(format(table("| ¦a | b¦ |"), "link")).toBe(table("| ¦a | b¦ |"));
  });
  it("are taken in one by one with Shift and an arrow, past the marks that are not shown", () => {
    const steps = (marked: string, key: string, times: number) => {
      const writer = new Writer(marked);
      return Array.from({ length: times }, () => {
        if (!writer.press(key, true)) throw new Error(`Nothing took ${key} at ${writer.text}`);
        return writer.text;
      });
    };
    expect(steps("A¦b**cd**e", "ArrowRight", 4)).toEqual(["A¦b¦**cd**e", "A¦b**c¦d**e", "A¦b**cd**¦e", "A¦b**cd**e¦"]);
    expect(steps("Ab**cd**e¦", "ArrowLeft", 4)).toEqual(["Ab**cd**¦e¦", "Ab**c¦d**e¦", "Ab¦**cd**e¦", "A¦b**cd**e¦"]);
    expect(steps("[ab¦](https://a.b/long) c", "ArrowRight", 2)).toEqual(["[ab](https://a.b/long)¦ ¦c", "[ab](https://a.b/long)¦ c¦"]);
    // Back again: what is no longer seen as selected is not.
    const writer = new Writer("A¦b**c¦d**e");
    writer.press("ArrowLeft", true);
    expect(writer.text).toBe("A¦b¦**cd**e");
    // A block that ends in a mark is left with the same key.
    expect(steps("a **b¦**\n\nNext", "ArrowRight", 1)).toEqual(["a **b**¦\n\n¦Next"]);
  });

  it.each([
    ["See [ab¦](https://a.b)\n\nNext.", "ArrowRight", "See [ab](https://a.b)X¦Next.", "See [ab](https://a.b)¦Next."],
    ["See **ab¦**\n\nNext.", "ArrowRight", "See **ab**X¦Next.", "See **ab**¦Next."],
    ["One.\n\n[¦ab](https://a.b) end.", "ArrowLeft", "One.X¦[ab](https://a.b) end.", "One.¦[ab](https://a.b) end."],
    ["One [ab](https://a.b)\n\n**¦cd** end.", "ArrowLeft", "One [ab](https://a.b)X¦**cd** end.", "One [ab](https://a.b)¦**cd** end."],
    ["See [ab¦](https://a.b)\n\nNext.", "ArrowDown", "See [ab](https://a.b)X¦", "See [ab](https://a.b)¦"],
    ["One.\n\n**¦cd** end.", "ArrowUp", "OnX¦**cd** end.", "On¦**cd** end."],
    ["See **ab¦** and more", "End", "See **ab**X¦", "See **ab**¦"],
    ["See and **¦ab**", "Home", "X¦**ab**", "¦**ab**"],
    // Where the address is seen, its letters are taken one by one, and it stays to be seen.
    ["Go [ab](https://¦example.org/test)now.", "ArrowRight", "Go [ab](https://X¦xample.org/test)now.", "Go [ab](https://¦xample.org/test)now."],
    ["Go [ab](https://¦example.org/test)now.", "ArrowLeft", "Go [ab](https:/X¦example.org/test)now.", "Go [ab](https:/¦example.org/test)now."],
    ["Go [ab](https://a.b¦)now.", "ArrowRight", "Go [ab](https://a.bX¦now.", "Go [ab](https://a.b¦now."],
  ])("leave the marks of the words beside them when %j is extended with %s and written over or deleted", (marked, key, written, deleted) => {
    const act = (then: (writer: Writer) => void) => after(marked, (writer) => {
      expect(writer.press(key, true)).toBe(true);
      then(writer);
    });
    expect(act((writer) => void writer.type("X"))).toBe(written);
    expect(act((writer) => writer.press("Backspace"))).toBe(deleted);
  });

  it("stay in sight while an address is selected from within, and are hidden for a selection from beside it", () => {
    expect(passedOver("Go [ab](https://¦a.b)now.", "ArrowRight")).toBe(0);
    expect(passedOver("Go [ab¦](https://a.b)now.", "ArrowRight")).toBe(2);
  });

  it("become a link by what is seen of them, though half a mark beside them is selected", () => {
    expect(after("A ¦few **¦bold** words", (writer) => formatWords(writer.view, "link"))).toBe("A [few ](¦)**bold** words");
    expect(after("A ¦few *¦*bold** words", (writer) => writer.put("https://a.b", "input.paste"))).toBe("A [few ](https://a.b)¦**bold** words");
    expect(after("A ¦few **bo¦ld** words", (writer) => formatWords(writer.view, "link"))).toBe("A ¦few **bo¦ld** words");
  });

  it("make their line a heading, a smaller one, and text again", () => {
    expect(format("¦Name¦", "heading")).toBe("## ¦Name¦");
    expect(format("¦Name¦", "heading", "heading")).toBe("### ¦Name¦");
    expect(format("Na¦me", "heading", "heading", "heading")).toBe("Na¦me");
  });
  it("are left alone in code, and a cell does not become a heading", () => {
    expect(format("```\n¦code¦\n```", "bold")).toBe("```\n¦code¦\n```");
    expect(format("| ¦a¦ | b |\n| --- | --- |", "heading")).toBe("| ¦a¦ | b |\n| --- | --- |");
  });
  it("become a link when an address is pasted over them", () => {
    expect(after("see ¦here¦", (writer) => expect(pasteWords(writer.view, " https://example.com ")).toBe(true))).toBe("see [here](https://example.com)¦");
    for (const [marked, pasted] of [["see ¦here¦", "words"], ["see here¦", "https://example.com"], ["¦https://a.example¦", "https://example.com"]] as const) {
      expect(pasteWords(new Writer(marked).view, pasted)).toBe(false);
    }
  });
});

const offer = (marked: string) => after(marked, (writer) => offerBlocks(writer.view));
const under = (marked: string) => after(marked, (writer) => writeUnder(writer.view));

describe("The buttons of a phone", () => {
  it("make the line an item or a to-do, whatever it was", () => {
    expect(format("Buy rope¦", "bullet")).toBe("- Buy rope¦");
    expect(format("## Buy¦ rope", "todo")).toBe("- [ ] Buy¦ rope");
    expect(format("- Buy rope¦", "todo")).toBe("- [ ] Buy rope¦");
    expect(format("| A¦ |\n| --- |", "todo")).toBe("| A¦ |\n| --- |");
  });

  it("open the list of blocks on an empty line, a new one when there are words in this", () => {
    expect(offer("One.\n\n¦\n\nTwo.")).toBe("One.\n\n/¦\n\nTwo.");
    expect(offer("One¦.\n\nTwo.")).toBe("One.\n\n/¦\n\nTwo.");
    expect(offer("- One¦\n- Two\n\nLast.")).toBe("- One\n\n/¦\n\n- Two\n\nLast.");
    expect(offer("One¦.")).toBe("One.\n\n/¦");
  });
});

describe("A press under the last words", () => {
  it("goes on in a new paragraph, and adds no empty lines to those that are there", () => {
    expect(under("¦One.\n\nLast.")).toBe("One.\n\nLast.\n\n¦");
    expect(under("¦One.\n\nLast.\n\n\n")).toBe("One.\n\nLast.\n\n¦");
    expect(under("¦")).toBe("¦");
    expect(under("¦One.\r\n\r\nLast.")).toBe("One.\r\n\r\nLast.\r\n\r\n¦");
  });
});

/** What is read, with the marks and the address each word has. */
const readWithMarks = (text: string): string => {
  const walk = (node: MdastNode & { url?: string }): string => {
    const inside = node.value ?? (node.children ?? []).map(walk).join("");
    const name = node.type === "link" ? node.url : { strong: "b", emphasis: "i", delete: "s", inlineCode: "code" }[node.type];
    return name === undefined ? inside + (node.type === "paragraph" || node.type === "tableCell" ? "/" : "") : `<${name} ${inside}>`;
  };
  return walk(parseDoc(text));
};

/** The same selection, made from the other side. */
const turned = (marked: string): Writer => {
  const writer = new Writer(marked);
  const { from, to } = writer.state.selection.main;
  writer.view.dispatch({ selection: { anchor: to, head: from } });
  return writer;
};

/** The words of it alone. */
const letters = (text: string) => text.replaceAll(/[<>/\s]|https?:\S+/g, "");

/** What a copy of the selected words holds. */
const copied = (marked: string): string => {
  const { state } = new Writer(marked);
  const { from, to } = state.selection.main;
  return state.facet(EditorView.clipboardOutputFilter).reduce((text, filter) => filter(text, state), state.sliceDoc(from, to));
};

describe("Words of a link or in bold, written over in part along with what is beside them", () => {
  const [U, V] = ["(https://a.b)", "(https://c.d)"];
  const cases: [marked: string, written: string, deleted: string, split?: string][] = [
    [`See [a¦b]${U} x¦ end`, `See [aX¦]${U} end`, `See [a¦]${U} end`, `See [a]${U}\n\n¦ end`],
    ["See **a¦b** x¦ end", "See **aX¦** end", "See **a¦** end", "See **a**\n\n¦ end"],
    ["See `a¦b` x¦ end", "See `aX¦` end", "See `a¦` end", "See `a`\n\n¦ end"],
    ["See ¦x **a¦b** end", "See X¦**b** end", "See ¦**b** end", "See \n\n¦**b** end"],
    [`See ¦x [a¦b]${U} end`, `See X¦[b]${U} end`, `See ¦[b]${U} end`],
    // One mark for both, or none of them would be read as one.
    ["**a¦b** x **c¦d**", "**aX¦d**", "**a¦d**", "**a**\n\n¦**d**"],
    ["*a¦b* ~~x~~ *c¦d*", "*aX¦d*", "*a¦d*"],
    [`[a¦b]${U} x [c¦d]${U}`, `[aX¦d]${U}`, `[a¦d]${U}`],
    [`[a¦b]${U} x [c¦d]${V}`, `[aX¦]${U}[d]${V}`, `[a¦]${U}[d]${V}`, `[a]${U}\n\n¦[d]${V}`],
    ["**a¦b** x *c¦d*", "**aX¦***d*", "**a¦***d*"],
    [`See **a¦b**\n\n[c¦d]${U} end`, `See **aX¦**[d]${U} end`, `See **a¦**[d]${U} end`],
    // One in another.
    [`**k [a¦b]${U} m** x¦ end`, `**k [aX¦]${U}** end`, `**k [a¦]${U}** end`, `**k [a]${U}**\n\n¦ end`],
    [`[**a¦b**]${U} x¦ end`, `[**aX¦**]${U} end`, `[**a¦**]${U} end`],
    [`***a¦b*** x ***c¦d***`, `***aX¦d***`, `***a¦d***`],
    ["**a `b¦c` d** x¦ end", "**a `bX¦`** end", "**a `b¦`** end"],
    // No mark is read beside a space.
    ["¦x **a¦ b**", "X¦ **b**", "¦ **b**"],
    ["**a ¦b** x¦ end", "**a X¦** end", "**a** ¦ end", "**a** \n\n¦ end"],
    ["¦x **a¦\nb** end", "X¦\n**b** end", "¦\n**b** end"],
    ["> **a\n> ¦b** x¦ end", "> **a\n> X¦** end", "> **a**\n> ¦ end"],
    [`¦x [a¦ b]${U}`, `X¦[ b]${U}`, `¦[ b]${U}`],
    // All of the words go with both marks, also when only one of those is in the selection.
    ["See **¦ab** x¦ end", "See X¦ end", "See ¦ end"],
    ["See ¦x **ab¦** end", "See X¦ end", "See ¦ end"],
    // A mark selected beside words that are not is no part of it.
    ["See **ab¦** x¦ end", "See **ab**X¦ end", "See **ab**¦ end"],
    ["See ¦x **¦ab** end", "See X¦**ab** end", "See ¦**ab** end"],
    // Nor do two that come together, or a space left at the edge, show their marks.
    ["**a¦b** x ¦**cd** end", "**aX¦cd** end", "**a¦cd** end", "**a**\n\n¦**cd** end"],
    ["**ab**¦ x ¦**cd** end", "**ab**X¦**cd** end", "**ab¦cd** end"],
    ["k ¦**ab¦ cd** end", "k **X¦ cd** end", "k ¦ **cd** end"],
    // The cells of a row stay apart.
    ["| **a¦b** | *c¦d* |\n| --- | --- |", "| **aX¦** | *d* |\n| --- | --- |", "| **a¦** | *d* |\n| --- | --- |"],
    ["| **a¦b** | **c¦d** |\n| --- | --- |", "| **aX¦** | **d** |\n| --- | --- |", "| **a¦** | **d** |\n| --- | --- |"],
  ];
  it.each(cases)("keep both marks: %j", (marked, written, deleted, split) => {
    const row = marked.startsWith("|");
    for (const make of [() => new Writer(marked), () => turned(marked)]) {
      const act = (then: (writer: Writer) => void): string => {
        const writer = make();
        then(writer);
        return writer.text;
      };
      expect(act((writer) => writer.type("X"))).toBe(written);
      expect(act((writer) => writer.put("X", "input.paste"))).toBe(written);
      // The first letter of an input method that said nothing before it.
      expect(act((writer) => writer.put("X", "input.type.compose.start"))).toBe(written);
      for (const key of ["Backspace", "Delete"]) expect(act((writer) => writer.press(key))).toBe(deleted);
      expect(act((writer) => writer.put("", "delete.cut"))).toBe(deleted);
      if (split !== undefined) expect(act((writer) => writer.put("\n\n", "input.split"))).toBe(split);
    }
    const before = marked.replaceAll("¦", "");
    // Nothing of a mark is read as text.
    for (const text of row ? [written, deleted] : [written, deleted, split ?? deleted]) expect(letters(readWithMarks(text.replace("¦", "")))).not.toMatch(/[*`[\]()]/);
    expect(letters(readWithMarks(before))).not.toMatch(/[*`[\]()]/);
  });

  it("lose a mark that Markdown cannot say there, and never an address, once they are deleted and not written over", () => {
    const marked = `**k [a¦b]${U}** x¦end`;
    expect(back(marked)).toBe(`k [a¦]${U}end`);
    expect(type(marked, "X")).toBe(`**k [aX¦]${U}**end`);
    // What makes room for an input method is no end of the writing.
    expect(after(marked, (writer) => writer.put("", "input"))).toBe(`**k [a¦]${U}**end`);
    expect(after("**a ¦b** x¦ end", (writer) => writer.put("", "input"))).toBe("**a ¦** end");
  });

  it("have each the address they had, as the page reads them", () => {
    for (const [marked, written, deleted] of [
      [`[a¦b]${U} x [c¦d]${V}`, "<https://a.b aX><https://c.d d>/", "<https://a.b a><https://c.d d>/"],
      [`**k [a¦b]${U} m** x¦ end`, "<b k <https://a.b aX>> end/", "<b k <https://a.b a>> end/"],
    ] as const) {
      expect(readWithMarks(type(marked, "X").replace("¦", ""))).toBe(written);
      expect(readWithMarks(back(marked).replace("¦", ""))).toBe(deleted);
    }
  });

  it("keep a space that is written last out of their marks, and go on after it", () => {
    for (const [marked, space, pasted] of [
      ["See **a¦b** x¦ end", "See **a** ¦ end", "See **aX** ¦ end"],
      ["**a ¦b** x¦ end", "**a**  ¦ end", "**a X** ¦ end"],
      [`[**a¦b**]${U} x¦ end`, `[**a**]${U} ¦ end`, `[**aX** ¦]${U} end`],
      ["**a¦b** x **c¦d**", "**a ¦d**", "**aX ¦d**"],
      ["¦x **a¦b** end", " ¦**b** end", "X ¦**b** end"],
    ] as const) {
      expect(type(marked, " ")).toBe(space);
      expect(after(marked, (writer) => writer.put("X ", "input.paste"))).toBe(pasted);
    }
  });

  it("take the mark they lack along when they are copied, cut or dragged, and leave none behind", () => {
    expect(copied(`[a¦b]${U} x¦ end`)).toBe(`[b]${U} x`);
    expect(copied(`¦x **[a¦b]${U}** end`)).toBe(`x **[a]${U}**`);
    expect(copied("**a¦ b** x *c ¦d*")).toBe(" **b** x *c* ");
    expect(copied("**a¦b** x **c¦d**")).toBe("**b** x **c**");
    expect(copied("a **¦bc¦** d")).toBe("bc");
    expect(copied("a ¦**bc¦ d** e")).toBe("bc");
    expect(copied("a **b¦c¦d**")).toBe("c");
  });

  it.each([
    // Back at its own edge, or beside marks alone that are not seen, nothing moves.
    [`This stays. ¦start [chart]${U}¦^ here.`, undefined],
    [`This stays. ^¦start [chart]${U}¦ here.`, undefined],
    [`x ¦start [chart]${U}¦^ here.`, undefined],
    [`This stays. [¦chart¦]${U}^ here.`, undefined],
    [`This stays. ^[¦chart¦]${U} here.`, undefined],
    [`This stays. ¦start [chart]${U}¦[^boat]${V} here.`, undefined],
    [`This stays. ¦start [ch¦^art]${U} here.`, undefined],
    [`x **a¦b c¦**^ end`, undefined],
    // Elsewhere, near or far, all is there.
    [`One [a¦b]${U} x¦ end. Two^`, `One [a]${U} end. Two¦[b]${U} x¦`],
    [`One ¦st [ch¦art]${U} here^.`, `One [art]${U} here¦st [ch]${U}¦.`],
    [`One^ two [a¦b]${U} x¦ end`, `One¦[b]${U} x¦ two [a]${U} end`],
    [`¦start [chart]${U}¦ [^boat]${V} here`, ` ¦start [chart]${U}¦[boat]${V} here`],
    [`¦x **a¦ b^** end`, ` **b**¦x **a**¦ end`],
    [`[ch^art]${U} ¦k [bo¦at]${V}`, `[ch]${U}¦k [bo]${V}¦[art]${U} [at]${V}`],
    // Across cells, whose bars stay.
    [`| First [ch¦art]${U} x | [bo¦at]${V} last, ^end. |\n| --- | --- |\n| A | B |`, `| First [ch]${U} | [at]${V} last, [art]${U} x \\| [bo]${V}¦end. |\n| --- | --- |\n| A | B |`],
    [`| ^First [ch¦art]${U} x | [bo¦at]${V} last |\n| --- | --- |`, `| [art]${U} x \\| [bo]${V}¦First [ch]${U} | [at]${V} last |\n| --- | --- |`],
    ["| ab¦^ | c¦d |\n| --- | --- |", undefined],
    ["| ab¦ | c¦^d |\n| --- | --- |", undefined],
    ["| ab¦ | c¦d^ |\n| --- | --- |", "| ab | d \\| c¦ |\n| --- | --- |"],
    ["*c^* k ¦文 中 ¦end", "*c¦文 中¦*  k end"],
  ])("are all there when they are dragged: %j", (marked, moved) => {
    const at = marked.replaceAll("¦", "").indexOf("^");
    const writer = new Writer(marked.replace("^", ""));
    const { state } = writer;
    const { from, to } = state.selection.main;
    const changes = state.changes([{ from, to }, { from: at, insert: wordsTaken(state, true) }]);
    writer.view.dispatch({ changes, selection: { anchor: changes.mapPos(at, -1), head: changes.mapPos(at, 1) }, userEvent: "move.drop" });
    expect(writer.text).toBe(moved ?? marked.replace("^", ""));
    undo(writer.view);
    expect(writer.state.sliceDoc()).toBe(state.sliceDoc());
  });

  it("keep their marks and addresses beside an address without any, which would go on over them", () => {
    const [H, W] = ["https://example.org", "www.example.org"];
    for (const [marked, pasted, words, addresses] of [
      [`¦start [ch¦art]${U} here.`, H, `<${H}>¦[art]${U} here.`, `<${H} ${H}><https://a.b art> here./`],
      [`¦start [ch¦art]${U} here.`, W, `[${W}](http://${W})¦[art]${U} here.`, `<http://${W} ${W}><https://a.b art> here./`],
      ["¦start **ch¦art** here.", H, `<${H}>¦**art** here.`, `<${H} ${H}><b art> here./`],
      [`¦[art]${U} here.`, `see ${H}`, `see <${H}>¦[art]${U} here.`, `see <${H} ${H}><https://a.b art> here./`],
      // A space ends it as it is.
      [`¦start¦ [art]${U} here.`, H, `${H}¦ [art]${U} here.`, `<${H} ${H}> <https://a.b art> here./`],
    ] as const) {
      const text = after(marked, (writer) => writer.view.dispatch(writer.state.update({ ...writer.state.replaceSelection(pasted), userEvent: "input.paste" })));
      expect(text).toBe(words);
      expect(readWithMarks(text.replace("¦", ""))).toBe(addresses);
    }
    expect(back(`See ${H}¦ a [ch¦art]${U} here.`)).toBe(`See <${H}>¦[art]${U} here.`);
  });

  it.each([
    // It is there once, and what is written after it is no part of it, however long the other one is.
    ["X", "<https://example.org>X¦[art]"],
    ["https://c.d", "<https://example.org><https://c.d>¦[art]"],
  ])("keep an address without marks as it is when %j is written right after it", (words, put) => {
    for (const address of [U, "(https://example.com/very/important/document)"]) {
      const marked = `See https://example.org¦ start [ch¦art]${address} last, end.`;
      const event = words === "X" ? "input.type" : "input.paste";
      expect(after(marked, (writer) => writer.view.dispatch(writer.state.update({ ...writer.state.replaceSelection(words), userEvent: event })))).toBe(`See ${put}${address} last, end.`);
    }
  });

  it.each([
    ["https://example.org/?ids[]=1", "<https://example.org/?ids[]=1>"],
    ["https://example.org/a_(b)", "<https://example.org/a_(b)>"],
    ["(https://example.org/a)", "(<https://example.org/a>)"],
    ["www.example.org/?ids[]=1&x=(a", "[www.example.org/?ids[]=1&x=\\(a](http://www.example.org/?ids[]=1&x=\\(a)"],
    ["www.example.org/[a", "[www.example.org/\\[a](http://www.example.org/\\[a)"],
    ["www.example.org/*a*_b_c_d", "[www.example.org/\\*a\\*\\_b_c_d](http://www.example.org/\\*a\\*\\_b_c_d)"],
  ])("end an address with signs in it where it ends by itself: %s", (address, put) => {
    const text = after(`¦start [ch¦art]${U} here.`, (writer) => writer.view.dispatch(writer.state.update({ ...writer.state.replaceSelection(address), userEvent: "input.paste" })));
    expect(text).toBe(`${put}¦[art]${U} here.`);
    const alone = address.startsWith("(") ? address.slice(1, -1) : address;
    expect(readWithMarks(text.replace("¦", ""))).toContain(`<${alone.replace(/^www/, "http://www")} ${alone}>`);
    expect(readWithMarks(text.replace("¦", ""))).toContain("<https://a.b art> here./");
  });

  it("leave an address alone that no mark can end where it does", () => {
    expect(after(`¦start [ch¦art]${U} here.`, (writer) => writer.put("https://example.org/a>b", "input.paste"))).toBe(`https://example.org/a>b¦[art]${U} here.`);
  });

  it.each([
    `See [ch¦art]${U} here¦, end.`, `See ¦the [ch¦art]${U} here`, `[a¦b]${U} x [c¦d]${V}`, `**k [a¦b]${U} m** x¦ end`, `See [¦ab¦]${U} end`, `See **[¦ab¦]${U}** end`,
    "**a¦b** x¦ end", "¦x **a¦b** end", "**a¦b** x **c¦d**", "**a¦b c¦d** end", "See `a¦b` x¦ end", "**a¦b** x\n\n*c¦d* end", "¦x\n\n**a¦b** end", "See **ab¦** x\n\n¦end",
  ])("are whole again when what is copied or cut of them is pasted where it was: %j", (marked) => {
    for (const make of [() => new Writer(marked), () => turned(marked)]) {
      for (const cut of [false, true]) {
        const writer = make();
        const words = wordsTaken(writer.state, cut);
        if (cut) writer.put("", "delete.cut");
        expect(writer.put(words, "input.paste").text.replace("¦", "")).toBe(marked.replaceAll("¦", ""));
      }
    }
  });

  it.each([
    // A link has no link in it: each keeps its own address, and what is beside them has none.
    [`See [ch¦art]${U} here¦, end`, `[B]${V} x`, `See [ch]${U}[B]${V} x¦, end`],
    [`See [ch¦art]${U} end`, `[B]${V} x`, `See [ch]${U}[B]${V} x¦[art]${U} end`],
    [`See [ch¦]${U} end`, `[B]${V}`, `See [ch]${U}[B]${V}¦ end`],
    [`See [¦ch¦]${U} end`, `[B]${V}`, `See [B]${V}¦ end`],
    [`**k [a¦b]${U} m** end`, `[B]${V}`, `**k [a]${U}[B]${V}¦[b]${U} m** end`],
    // Nor are bold words in bold ones, and a paragraph ends them.
    ["**a¦c** end", "**B** x", "**aB** x¦**c** end"],
    ["**a¦c** end", "x\n\ny", "**a**x\n\ny¦**c** end"],
    // One kind may be within another.
    ["**a¦c** end", `[B]${V}`, `**a[B]${V}¦c** end`],
    [`[a¦c]${U} end`, "**B**", `[a**B**¦c]${U} end`],
    // A space at the end of what is put goes after the mark that ends there.
    ["**a¦** end", "x ", "**ax** ¦ end"],
    ["**a**¦ end", " x", "**a** x¦ end"],
  ])("keep their marks, and what has some of its own keeps those, when it is put among them: %j", (marked, words, put) => {
    expect(after(marked, (writer) => writer.put(words, "input.paste"))).toBe(put);
    const [at, ...more] = [marked.indexOf("¦"), marked.lastIndexOf("¦")];
    if (more[0] !== at) return;
    const dropped = after(marked, (writer) => writer.view.dispatch({ changes: { from: at, insert: words }, selection: { anchor: at, head: at + words.length }, userEvent: "input.drop" }));
    expect(dropped.replaceAll("¦", "")).toBe(put.replace("¦", ""));
  });

  it("are as they were after one undo, and are left alone by what puts marks on them", () => {
    expect(after(`See [a¦b]${U} x¦ end`, (writer) => { writer.type("X"); undo(writer.view); })).toBe(`See [a¦b]${U} x¦ end`);
    expect(after("See **a¦b** x¦ end", (each) => formatWords(each.view, "bold"))).toBe("See **a¦b x¦** end");
  });
});
