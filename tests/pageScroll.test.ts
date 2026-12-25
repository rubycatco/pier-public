import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { expect, it } from "vitest";

const web = fileURLToPath(new URL("../packages/web/src/", import.meta.url));

const SCROLLS = /\.scroll(?:Top|Left)\s*[-+]?=(?!=)|\.scroll(?:To|By|IntoView)\b[?.]*\(/;

/** What scrolls only where no list, conversation or Doc with requests to answer is in what it scrolls. */
const NO_REQUESTS_THERE = [
  "kit/KitSamples.tsx",
  // The window, which `useRequestsGuard` never takes for the reader's scrolling.
  "pwa/viewport.ts",
  // Pages without such requests, and the Board, whose one request has a guard of its own (`useRequestGuard`).
  "ui/AgentDetails.tsx", "ui/Board.tsx", "ui/BoardBookmarks.tsx", "ui/BoardDecisions.tsx", "ui/Docs.tsx", "ui/Manage.tsx", "ui/ManageUsage.tsx",
  "ui/Runs.tsx", "ui/Threads.tsx", "ui/TimeZoneSettings.tsx", "ui/useBoardPaneScroll.ts", "ui/useDocReturn.ts", "ui/useSortableList.ts",
  // A menu, a log, a text field, or a row of files or pictures, which scrolls by itself.
  "ui/BackgroundStrip.tsx", "ui/CommandPalette.tsx", "ui/DiscussRequest.tsx", "ui/DocBlockActions.tsx", "ui/DraftFiles.tsx", "ui/ImagePreview.tsx",
  "ui/Mentions.tsx", "ui/MessageBody.tsx", "ui/ReceiptRunCard.tsx", "ui/References.tsx",
];

it("scrolls requests only through pageScroll.ts, so that no button it moves is taken for one the reader scrolled to (T-1810)", () => {
  const sources = globSync("**/*.{ts,tsx}", { cwd: web }).filter((path) => !path.endsWith(".test.ts"));
  expect(sources.length).toBeGreaterThan(100);
  const found = sources.filter((path) => path !== "ui/pageScroll.ts" && SCROLLS.test(readFileSync(web + path, "utf8")));
  expect(found.toSorted()).toEqual(NO_REQUESTS_THERE.toSorted());
});
