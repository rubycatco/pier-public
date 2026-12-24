/**
 * The UI Kit's samples (packages/web/kit.html and src/kit/; T-1250, D-239) cover the Kit and stay out of the product:
 * - each preset and component ui/bits.tsx, ui/kit.tsx, ui/kitSelect.tsx, ui/Segmented.tsx and ui/ChannelViewSwitch.tsx export has a
 *   sample under its own name, so a control added to the Kit comes with one, and no sample names an export that is gone;
 * - nothing of the app imports src/kit/;
 * - the samples' classes are ones the app uses. index.css keeps src/kit out of what Tailwind reads, so a class of
 *   their own would not exist on the samples page either.
 * `tests/webBundleBudget.test.ts` checks that the built page holds no sample.
 */
import { globSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

const web = join(import.meta.dirname, "../packages/web/src");
const read = (path: string) => readFileSync(join(web, path), "utf8");
const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const KIT_FILES = ["ui/bits.tsx", "ui/kit.tsx", "ui/kitSelect.tsx", "ui/PageSky.tsx", "ui/Segmented.tsx", "ui/ChannelViewSwitch.tsx"] as const;
/** Exports that are not controls of their own, with where they show instead. */
const NOT_SAMPLED: Readonly<Record<string, string>> = {
  BACKDROP: "the page behind a dialog; ModalDialog has the sample",
  DIALOG_TITLE: "the name of a dialog; ModalDialog has the sample",
  channelSigil: "the icon name ChannelIcon draws, which has the sample",
  KitProvider: "the providers around a page; the samples page sits in it",
  ChannelCells: "the views and the guide in a channel's header; CHANNEL_STRIP has the sample",
  ChannelViewSwitch: "the views in a channel's header; CHANNEL_STRIP has the sample",
  ChannelViewPhoneRow: "the line of views under a narrow header; CHANNEL_STRIP has the sample",
  HEADER: "the bar without its sky; PageHeader has the sample",
  CalmSky: "the sky in a header; PageHeader and CHANNEL_STRIP have the sample",
  PageSky: "the Board's times of day; it needs a whole window",
  PageSkyAhead: "the empty header of a page that loads; it needs a whole window",
  toasts: "the toast manager behind reportFailure, which has the sample",
};

const sampleFiles = globSync("kit/*.tsx", { cwd: web });
const appFiles = globSync("**/*.{ts,tsx}", { cwd: web, exclude: ["kit/**", "**/*.test.*"] });

describe("UI Kit samples", () => {
  it("show every preset and component of the Kit, under the name a page imports", () => {
    const exported = KIT_FILES.flatMap((file) => [...read(file).matchAll(/^export (?:const|function) (\w+)/gm)].map((m) => m[1]!));
    const sampled = sampleFiles.flatMap((file) => [...read(file).matchAll(/^\s+name: "(\w+)",$/gm)].map((m) => m[1]!));
    expect(sampleFiles.length, "src/kit/ has the samples").toBeGreaterThan(0);
    expect(
      exported.filter((name) => !(name in NOT_SAMPLED) && !sampled.includes(name)),
      "Add a sample to packages/web/src/kit/ for each control the Kit gains (D-239)",
    ).toEqual([]);
    expect(sampled.filter((name) => !exported.includes(name)), "Samples of exports that are gone").toEqual([]);
    expect(sampled.filter((name, index) => sampled.indexOf(name) !== index), "Samples shown twice").toEqual([]);
    expect(Object.keys(NOT_SAMPLED).filter((name) => !exported.includes(name)), "Stale NOT_SAMPLED entries").toEqual([]);
  });

  it("are not imported by the app", () => {
    const importsKit = /(?:\bfrom\s+|\bimport\s*\(?\s*)["'][^"']*\/kit\/[^"']*["']/;
    expect(appFiles.filter((file) => importsKit.test(read(file)))).toEqual([]);
  });

  it("use only classes the app uses", () => {
    const appText = appFiles.map(read).join("\n");
    const classes = new Set<string>();
    for (const file of sampleFiles) {
      for (const match of read(file).matchAll(/className=(?:"([^"]*)"|\{`([^`]*)`\})/g)) {
        const text = (match[1] ?? match[2]!).replace(/\$\{[^}]*\}/g, " ");
        for (const word of text.split(/\s+/)) if (word !== "") classes.add(word);
      }
    }
    expect(classes.size).toBeGreaterThan(0);
    expect(
      [...classes].filter((word) => !new RegExp(`(?<![\\w-])${escape(word)}(?![\\w-])`).test(appText)),
      "Tailwind does not read src/kit (index.css): take a class the app already uses, or extend the Kit in src/ui",
    ).toEqual([]);
  });
});
