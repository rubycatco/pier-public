/**
 * The UI Kit's samples (T-1250, D-239) cover the Kit and stay out of the product. Those of the shared controls are in
 * packages/design/samples and also on the public page of Pier's design (T-1974). Those of what only Pier's pages use
 * are in packages/web/src/kit, and packages/web/kit.html shows them all:
 * - each preset and component the files in KIT_FILES export has a sample under its own name and names its file, so a
 *   control added to the Kit comes with one, and no sample names an export that is gone;
 * - nothing of the app imports them;
 * - their classes are ones the app uses. index.css keeps them out of what Tailwind reads, so a class of their own
 *   would not exist on kit.html either.
 * `tests/webBundleBudget.test.ts` checks that the built page holds no sample.
 */
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { readWebSource, webSources } from "./webSources.ts";

const repo = join(import.meta.dirname, "..");
const read = (path: string) => readWebSource(repo, path);
const escape = (word: string) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const KIT_FILES = ["design/bits.tsx", "design/charts.tsx", "design/kit.tsx", "design/kitSelect.tsx", "design/Segmented.tsx", "design/brand.tsx", "ui/PageSky.tsx", "ui/ChannelViewSwitch.tsx", "ui/Avatar.tsx", "ui/RuntimeIcon.tsx", "ui/ModelName.tsx", "ui/RefStub.tsx", "ui/ReturningBackLink.tsx"] as const;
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
  TO_CHANNELS: "where a BackLink goes from a page without a list of its own; BackLink has the sample",
  RefMarksContext: "how Tasks stand; a sample has none to ask about",
  TASK_MARK: "the icons TaskMark draws",
  TaskMark: "the mark in a RefStub, which has the sample",
  RefParts: "the mark and words in a stub; RefStub has the sample",
  MODEL_IN_LINE: "how ModelName draws its words in a list of messages; ModelName has the sample",
  toasts: "the toast manager behind reportFailure, which has the sample",
};

const isSample = (file: string) => /^(?:kit|samples)\//.test(file);
const sources = webSources(repo, "**/*.{ts,tsx}");
const sampleFiles = sources.filter((file) => isSample(file) && file.endsWith(".tsx"));
const appFiles = sources.filter((file) => !isSample(file));

describe("UI Kit samples", () => {
  it("show every preset and component of the Kit, under the name a page imports", () => {
    const exported = new Map(KIT_FILES.flatMap((file) =>
      [...read(file).matchAll(/^export (?:const|function) (\w+)/gm)].map((m) => [m[1]!, file.replace(/^design\/(\w+)\.tsx$/, "@pier/design/$1")] as const)));
    const samples = sampleFiles.flatMap((file) => [...read(file).matchAll(/^\s+name: "(\w+)",\n\s+from: "([^"]+)",$/gm)].map((m) => ({ name: m[1]!, from: m[2]! })));
    const sampled = samples.map(({ name }) => name);
    for (const place of ["kit/", "samples/"]) expect(sampleFiles.some((file) => file.startsWith(place)), `${place} has samples`).toBe(true);
    expect(
      [...exported.keys()].filter((name) => !(name in NOT_SAMPLED) && !sampled.includes(name)),
      "Add a sample to packages/design/samples for each control the Kit gains, or to packages/web/src/kit/pageSamples.tsx for one of Pier's own (D-239)",
    ).toEqual([]);
    expect(samples.filter(({ name, from }) => exported.get(name) !== from), "Samples of exports that are gone, or from another file").toEqual([]);
    expect(sampled.filter((name, index) => sampled.indexOf(name) !== index), "Samples shown twice").toEqual([]);
    expect(Object.keys(NOT_SAMPLED).filter((name) => !exported.has(name)), "Stale NOT_SAMPLED entries").toEqual([]);
  });

  it("are not imported by the app", () => {
    const importsKit = /(?:\bfrom\s+|\bimport\s*\(?\s*)["'](?:[^"']*\/(?:kit|samples)\/[^"']*|@pier\/design\/samples)["']/;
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
      "Tailwind does not read the samples for Pier's own stylesheet (index.css): take a class the app already uses, or extend the Kit in packages/design",
    ).toEqual([]);
  });
});
