import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { UsageError } from "./api.ts";
import { atMost, conversationTarget, noArguments, parseArgs } from "./arguments.ts";

describe("conversationTarget", () => {
  it("takes channels, threads, direct conversations, Tasks, Docs and ids as they are, and a bare name as a channel", () => {
    const id = "0b9c1d6e-2f3a-4b5c-8d7e-9f0a1b2c3d4e";
    for (const target of ["#dev", "#dev:12", "@keel", "@keel:12", "T-5", "t-5", "D-12", "d-12", id, `${id}:12`]) {
      expect(conversationTarget(target)).toBe(target);
    }
    expect(conversationTarget("dev")).toBe("#dev");
    // Only a real reference is one: these are channel names.
    expect(conversationTarget("T-0")).toBe("#T-0");
    expect(conversationTarget("D-12x")).toBe("#D-12x");
  });
});

describe("refusing arguments a command would not use", () => {
  it("refuses any argument to a command that takes none, and lets none pass", () => {
    expect(() => noArguments("pier actors", [])).not.toThrow();
    expect(() => noArguments("pier actors", ["--all"])).toThrow(new UsageError('pier actors takes no arguments, not "--all".'));
  });

  it("refuses more positional arguments than a command uses", () => {
    expect(() => atMost(1, ["T-1"], "Name one Task.")).not.toThrow();
    expect(() => atMost(1, ["T-1", "now"], "Name one Task.")).toThrow(new UsageError('Too many arguments: "T-1 now". Name one Task.'));
  });
});

const parse = (...args: string[]) =>
  parseArgs({
    args,
    allowPositionals: true,
    options: {
      old: { type: "string", multiple: true },
      new: { type: "string", multiple: true },
      out: { type: "string", short: "o" },
      reopen: { type: "boolean" },
    },
  });

describe("an option's value that starts with a dash (T-1498)", () => {
  it("is taken as it is: a list item, a rule, a table's edge, an option named in a sentence, a number", () => {
    for (const text of ["- item", "- one\n- two=2", "-修复", "---", "- [ ] --new", "--limit 5 is the most", "-1", "-", "--=x"]) {
      expect(parse("D-1", "--old", text, "--new", text, "--reopen"), text).toMatchObject({
        values: { old: [text], new: [text], reopen: true },
        positionals: ["D-1"],
      });
    }
    expect(parse("-o", "- odd name").values).toEqual({ out: "- odd name" });
  });

  it("is not made of the option after one whose value was left out", () => {
    for (const next of ["--new", "--new=- item", "--new=one\ntwo words", "--reopen", "--nwe", "-o", "--"]) {
      expect(() => parse("D-1", "--old", next, "x"), next).toThrow(/^Option '--old' argument is ambiguous/);
    }
    expect(() => parse("D-1", "--old")).toThrow(/^Option '--old <value>' argument missing/);
  });

  it("may still be written after =, whatever it reads as", () => {
    expect(parse("--old=--new", "--new=- item").values).toEqual({ old: ["--new"], new: ["- item"] });
  });

  it("leaves what follows -- alone", () => {
    expect(parse("--old", "- item", "--", "--old", "- item")).toMatchObject({ values: { old: ["- item"] }, positionals: ["--old", "- item"] });
  });

  it("holds for every command: none reads its options with Node's parseArgs itself", () => {
    const directory = new URL("./", import.meta.url);
    const sources = readdirSync(directory).filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "arguments.ts");
    expect(sources).toContain("doc.ts");
    expect(sources.filter((name) => readFileSync(new URL(name, directory), "utf8").includes('from "node:util"'))).toEqual([]);
  });
});
