/**
 * The table list in docs/DESIGN.md §3 names exactly the tables in `packages/server/src/db/schema.ts`.
 *
 * DESIGN.md is read before every change, and its list of tables fell behind the schema once: a table
 * the specification does not name is one its rules were never checked against. Columns are not
 * compared: `schema.ts` is where they are written, and §3 keeps no copy of them.
 *
 * Both files are read as text, like the import boundaries in architecture.test.ts.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const read = (path: string): string => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");

const SCHEMA_PATH = "packages/server/src/db/schema.ts";
const DESIGN_PATH = "docs/DESIGN.md";

/** The name a `pgTable(` call gives its table, whether on the same line or the next. */
const TABLE_DEFINITION = /\bpgTable\(\s*"([a-z_]+)"/g;
const TABLE_CALL = /\bpgTable\(/g;

/** A row of a §3 table whose first cell is one name in backticks. */
const LISTED_TABLE = /^\| `([a-z_]+)` \|/gm;

function schemaTables(source: string): string[] {
  return [...source.matchAll(TABLE_DEFINITION)].map(([, name]) => name!);
}

/** §3 of the document: from its heading to the next heading of the same level. */
function tableSection(design: string): string {
  const start = design.search(/^## 3\. /m);
  if (start === -1) throw new Error(`${DESIGN_PATH} has no "## 3." heading`);
  const rest = design.slice(start + 1);
  const end = rest.search(/^## /m);
  return end === -1 ? rest : rest.slice(0, end);
}

function listedTables(design: string): string[] {
  return [...tableSection(design).matchAll(LISTED_TABLE)].map(([, name]) => name!);
}

describe("the table list in DESIGN.md §3", () => {
  const schema = read(SCHEMA_PATH);
  const design = read(DESIGN_PATH);

  it("finds the name of every table the schema defines", () => {
    // A `pgTable(` this file cannot read a name from would otherwise go unchecked.
    expect(schemaTables(schema)).toHaveLength([...schema.matchAll(TABLE_CALL)].length);
    expect(schemaTables(schema).length).toBeGreaterThan(0);
  });

  it("names each table of the schema once, and no other", () => {
    // Sorted and compared whole: a table left out, a row kept for a table that is gone, and a table
    // listed twice each fail. To fix it, change the list in §3.1, and write the table's rules in §4.
    expect(listedTables(design).toSorted()).toEqual(schemaTables(schema).toSorted());
  });
});

describe("reading the table list", () => {
  it("reads only §3, and only rows that begin with a name in backticks", () => {
    const design = [
      "## 2. Before",
      "| `not_a_table` | outside §3 |",
      "## 3. Tables",
      "| Table | What for |",
      "|---|---|",
      "| `runs` | A row. |",
      "| `runs` | The same table again. |",
      "| **`Actor`** | Not a table row. |",
      "Prose that names `messages` lists nothing.",
      "## 4. After",
      "| `wakes` | outside §3 |",
    ].join("\n");
    expect(listedTables(design)).toEqual(["runs", "runs"]);
  });

  it("reads a table's name from either way of writing its definition", () => {
    const source = ['export const a = pgTable("one_table", {', "export const b = pgTable(", '  "other_table",'].join("\n");
    expect(schemaTables(source)).toEqual(["one_table", "other_table"]);
  });
});
