import { expect, it } from "vitest";

import { repoPullLine } from "./repoPullLine.ts";

it("links only Pier's numbered pull request and leaves the rest of the GitHub line intact", () => {
  const rest = " Fix @ada [#5](https://example.org/)\nwithout merging, by dependabot[bot] (T-12).";
  const url = "https://github.com/acme-inc/shop.web/pull/21";
  expect(repoPullLine(`Closed [#21](${url})${rest}`)).toEqual({ action: "Closed", number: "21", url, rest });
  expect(repoPullLine(`Merged [#21](${url}), by ada.`)?.rest).toBe(", by ada.");
  expect(repoPullLine(`Merged [#22](${url}) Fix, by ada.`)).toBeUndefined();
  expect(repoPullLine("Merged [#21](https://example.org/a/b/pull/21) Fix, by ada.")).toBeUndefined();
  expect(repoPullLine("Merged #21 Fix @ada, by alice.")).toBeUndefined();
  expect(repoPullLine("Closed #24 Bump rack without merging, by bob.")).toBeUndefined();
  expect(repoPullLine("Pull requests of acme/shop closed between two rounds were not all read.")).toBeUndefined();
});
