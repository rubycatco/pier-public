/** What the tests of a section open under a line share (T-1724): two Docs, and what stands on the page. */

import type { Locator, Page } from "playwright";

import type { DocContentResponse, DocResponse } from "../../packages/shared/src/protocol/index.ts";

export const SOURCE = `# Rules

## Merging

Ask before each merge.

Then wait.

## Same

One.

## Same

Two.

## Closing

Say what changed.`;

export const under = (page: Page) => page.locator("[data-under-section]");
export const tag = (page: Page, ref: string) => page.locator(`.doc-prose > .markdown [data-pier-ref="${ref}"]`).first();
/** What this reader has not saved, by Doc. */
export const unsaved = (page: Page) => page.evaluate(`(() => {
  const kept = Object.entries(localStorage).filter(([name]) => name.startsWith("pier.newDocDrafts.") && name.includes(":EDIT:"));
  return Object.assign({}, ...kept.map(([, value]) => JSON.parse(value)));
})()`) as Promise<Record<string, { base_version: number; content: string }>>;

export async function show(page: Page, link: Locator): Promise<void> {
  await link.hover();
  await page.getByRole("button", { name: "Show under this line" }).click();
}

type Api = <T>(method: string, path: string, body?: unknown, token?: string) => Promise<T>;

/** A Doc with the rules, and one that names its sections; new ones for each case. */
export async function world(api: Api) {
  const rules = (await api<DocResponse>("POST", "/api/docs", { title: "Rules", content: SOURCE })).doc.ref;
  const content = `# Plan\n\nFirst.\n\nMerge as in ${rules} §1 says.\n\n- Closing: ${rules} §4\n  - below it\n- Other\n\n| Step | See |\n| --- | --- |\n| Merge | ${rules} §1 |\n| Name | ${rules} §2 |\n\n## By ${rules} §1\n\nLast.`;
  const plan = (await api<DocResponse>("POST", "/api/docs", { title: "Plan", content })).doc.ref;
  const text = async (ref: string) => (await api<DocContentResponse>("GET", `/api/docs/${ref}`)).content;
  const write = async (ref: string, change: (now: string) => string) => {
    const now = await api<DocContentResponse>("GET", `/api/docs/${ref}`);
    await api("PUT", `/api/docs/${ref}/content`, { base_version: now.doc.version, content: change(now.content) });
  };
  return { rules, plan, content, text, write };
}
