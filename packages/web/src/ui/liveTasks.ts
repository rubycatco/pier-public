/**
 * What keeps the Tasks on screen up to date, and reads for a hidden tab, loaded once after the first screen. One file for
 * all, as they stand on the same modules: a file of its own for each has the build cut more pieces out of the first
 * load, which grows with each.
 */

export { readNeeds } from "../pwa/readNeeds.ts";
export { createTaskRows } from "../sync/taskRows.ts";
export { RefMarksFeed } from "./RefMarksFeed.tsx";
