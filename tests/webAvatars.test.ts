import { expect } from "vitest";

import { describeWeb, webTest } from "./web/harness.ts";

const it = webTest.extend("picker", async ({ web }, { onCleanup }) => {
  const { api, browser, server, signIn, workspace } = web;
  const context = await browser.newContext({ viewport: { width: 1280, height: 840 }, serviceWorkers: "block" });
  onCleanup(() => context.close());
  const handle = workspace.agent.handle;
  const path = `/api/conversations/%23${workspace.channelName}/messages`;
  await api("GET", path, undefined, workspace.agent.token);
  await api("POST", path, { content: "Hello from the pier." }, workspace.agent.token);
  await api("GET", path);
  await api("POST", path, { content: "Welcome!" });

  const page = await context.newPage();
  await signIn(page);
  // Start in Letterpress, which is no longer the default, to see the cat change look.
  await page.goto(`${server.url}/#/settings`);
  await page.getByRole("radio", { name: "Letterpress" }).click();
  const chat = await context.newPage();
  await chat.goto(`${server.url}/#/c/${workspace.channelName}`);
  const face = (name: string) => chat.locator(`[data-finger-avatar-trigger="${name}"]`).first();
  const person = face(workspace.owner.handle);
  const cat = face(handle);
  await cat.locator("[data-avatar-species]").waitFor();

  await page.setViewportSize({ width: 320, height: 640 });
  await page.getByRole("radio", { name: "Pixel Pier" }).click();
  const dialog = page.getByRole("dialog");
  const save = async () => {
    await dialog.getByRole("button", { name: "Save", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
  };
  return { page, chat, person, cat, dialog, save };
});

describeWeb("Fixed portraits", () => {
  it("keeps a person's choice across tabs and themes until they reset it", async ({
    picker: { page, person, cat, dialog, save },
  }) => {
    await person.locator('[data-portrait="pier:blue-cap"]').waitFor();
    const change = page.getByRole("button", { name: "Change avatar", exact: true });
    await change.click();
    const girl = dialog.getByRole("button", { name: "Girl in a yellow hat" });
    await girl.click();
    expect(await dialog.locator("button[aria-pressed]").count()).toBe(12);
    expect(await dialog.getByRole("textbox").count()).toBe(0);
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await save();
    await person.locator('[data-portrait="pier:yellow-hat"]').waitFor();
    await page.reload();
    await change.click();
    expect(await girl.getAttribute("aria-pressed")).toBe("true");
    await dialog.getByRole("button", { name: "Reset to default" }).click();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await page.getByRole("radio", { name: "Letterpress" }).click();
    await cat.locator("[data-avatar-species]").waitFor();
    await person.locator('[data-portrait="pier:yellow-hat"]').waitFor();
    await change.click();
    await dialog.getByRole("button", { name: "Reset to default" }).click();
    await save();
    await person.locator("[data-human-avatar-palette]").waitFor();
  }, 45_000);

  it("shows a choice from each collection in chat and the sidebar and restores the original cat on reset", async ({
    web: { api, server, workspace }, picker: { page, chat, cat, dialog, save },
  }) => {
    const handle = workspace.agent.handle;
    await api("POST", `/api/conversations/%40${handle}/pin`, { pinned: true });
    const pinned = chat.locator(`nav a[href="#/dm/${handle}"]`);
    const original = await cat.locator("[data-portrait]").getAttribute("data-portrait");
    await pinned.locator(`[data-portrait="${original}"]`).waitFor();
    await page.setViewportSize({ width: 320, height: 480 });
    await page.goto(`${server.url}/#/manage?section=agents`);
    const edit = page.getByRole("button", { name: `Change avatar for @${handle}` });
    await edit.click();
    await dialog.getByRole("group", { name: "Cats" }).waitFor();
    for (const name of ["Cats", "Tidepool", "Workshop", "Woodland Post", "Pier Diner", "Night Watch"]) {
      expect(await dialog.getByRole("group", { name }).getByRole("button").count()).toBe(12);
    }
    expect(await dialog.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    const footer = await dialog.locator("footer").boundingBox();
    expect(footer && footer.y + footer.height).toBeLessThanOrEqual(480);
    expect(await dialog.locator('[data-portrait="pier:yellow-hat"]').count()).toBe(0);
    const otherCat = original === "pier:calico" ? "pier:bell" : "pier:calico";
    for (const next of [otherCat, "pier:otter", "pier:floppy", "pier:fox", "pier:toast", "pier:telescope"]) {
      const portrait = `[data-portrait="${next}"]`;
      const choice = dialog.locator(`button:has(${portrait})`);
      await choice.click();
      await save();
      await cat.locator(portrait).waitFor();
      await pinned.locator(portrait).waitFor();
      await page.reload();
      await edit.locator(portrait).waitFor();
      await edit.click();
      await choice.waitFor();
      expect(await choice.getAttribute("aria-pressed")).toBe("true");
      // Reopening the picker should reveal the saved choice even in the last row.
      await dialog.locator("button[aria-pressed=true]:focus").waitFor();
      const bounds = (await choice.boundingBox())!;
      expect(bounds.y + bounds.height).toBeLessThanOrEqual((await dialog.locator("footer").boundingBox())!.y);
    }
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await page.goto(`${server.url}/#/settings`);
    await page.getByRole("radio", { name: "Letterpress" }).click();
    await chat.locator('html[data-theme="letterpress"]').waitFor();
    await cat.locator('[data-portrait="pier:telescope"]').waitFor();
    await page.getByRole("radio", { name: "Pixel Pier" }).click();
    await page.goto(`${server.url}/#/manage?section=agents`);
    await edit.click();
    await dialog.getByRole("button", { name: "Reset to default" }).click();
    await save();
    await cat.locator(`[data-portrait="${original}"]`).waitFor();
    await pinned.locator(`[data-portrait="${original}"]`).waitFor();
  }, 45_000);
});
