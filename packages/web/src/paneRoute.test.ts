import { describe, expect, it } from "vitest";
import { detailHash, managePaneHash, paneHref, paneRoute, samePaneSource } from "./paneRoute.ts";

describe("Workspace pane links", () => {
  const id = "db0bd255-3a54-44fa-aea3-b652967eaa17";
  it("keeps existing Task and thread links and leaves standalone pages alone", () => {
    for (const base of ["#/board", "#/activity", "#/inbox", "#/c/general"]) {
      const hash = base + "?task=T-8";
      expect(paneHref(base, "#/t/T-8")).toBe(hash);
      expect(paneRoute(hash)).toMatchObject({ base, open: true, task: "T-8" });
    }
    for (const base of ["#/c/general", "#/dm/keel"]) {
      const hash = base + "%3A7?m=2";
      expect(paneHref(base, hash)).toBe(hash);
      expect(paneRoute(hash)).toMatchObject({ open: true, base });
      expect(paneRoute(base + "?details=1")).toMatchObject({ open: true, base });
    }
    expect(paneRoute("#/t/T-8").open).toBe(false);
    expect(paneRoute("#/d/D-2").open).toBe(false);
  });

  it("keeps the Board on one Doc's work while a Task is open beside it, and after it closes (T-593)", () => {
    expect(paneHref("#/board?outcome=D-82", "#/t/T-8")).toBe("#/board?outcome=D-82&task=T-8");
    expect(paneRoute("#/board?outcome=D-82&task=T-8")).toMatchObject({ base: "#/board?outcome=D-82", open: true, task: "T-8" });
    const queue = "#/board?home=dev&view=decisions&by=work";
    expect(paneHref(queue, "#/t/T-8")).toBe(`${queue}&task=T-8`);
    expect(paneRoute(`${queue}&task=T-8`)).toMatchObject({ base: queue, open: true, task: "T-8" });
    expect(paneHref("#/board?by=work", "#/t/T-8")).toBe("#/board?by=work&task=T-8");
    expect(paneRoute("#/board?by=work&task=T-8")).toMatchObject({ base: "#/board?by=work", open: true, task: "T-8" });
  });

  it("keeps the Threads page's All under a Task or a thread, and back when it closes (T-1241)", () => {
    const all = "#/threads?view=all";
    expect(paneHref(all, "#/t/T-42")).toBe(`${all}&task=T-42`);
    expect(paneRoute(`${all}&task=T-42`)).toMatchObject({ base: all, open: true, task: "T-42" });
    expect(paneRoute(`#/threads?task=T-42&view=all`)).toMatchObject({ base: all, task: "T-42" });
    // From a Task to a thread and back to a Task: All throughout.
    const thread = paneHref(paneRoute(`${all}&task=T-42`).base, "#/c/general%3A3?m=2")!;
    expect(paneRoute(thread)).toMatchObject({ base: all, detail: { target: "#general:3", message: 2 } });
    expect(paneRoute(paneHref(paneRoute(thread).base, "#/t/T-7")!)).toMatchObject({ base: all, task: "T-7" });
    // Unread is unchanged, and so is Activity.
    expect(paneRoute("#/threads?task=T-42").base).toBe("#/threads");
    expect(paneRoute("#/activity?kind=thread&task=T-42").base).toBe("#/activity");
  });

  it("keeps how the pane is shown while the Threads page goes between Unread and All, and nowhere else (T-1241)", () => {
    expect(samePaneSource("#/threads", "#/threads?view=all")).toBe(true);
    expect(samePaneSource("#/threads?view=all", "#/threads")).toBe(true);
    expect(samePaneSource("#/board", "#/board")).toBe(true);
    expect(samePaneSource("#/threads", "#/activity")).toBe(false);
    expect(samePaneSource("#/board", "#/board?home=general")).toBe(false);
    expect(samePaneSource("#/c/general", "#/c/ops")).toBe(false);
  });

  it("recovers the source and the destination section or reply after a reload", () => {
    const base = "#/d/D-9?section=a";
    const doc = detailHash(base, "#/d/D-2?section=x%20y");
    expect(paneRoute(doc)).toMatchObject({
      base, detail: { kind: "doc", ref: "D-2", section: "x y" },
    });
    expect(paneRoute(paneHref("#/activity", "#/c/desk%3A3?m=2")!)).toMatchObject({
      base: "#/activity", detail: { target: "#desk:3", message: 2 },
    });
    expect(paneRoute(paneHref(base, "#/t/T-8")!)).toMatchObject({ base, task: "T-8", detail: undefined });
    expect(paneRoute(`#/board?task=T-8&trace=${id}`)).toMatchObject({
      base: "#/board", task: "T-8",
    });
  });

  it("keeps Manage sections and pairing links when switching from a computer to its agents or limits", () => {
    for (const base of ["#/computers", "#/manage?section=agents", "#/pair/ABC-123"]) {
      const computer = managePaneHash(base, "computer", id);
      expect(paneHref(base, computer)).toBe(computer);
      expect(paneRoute(computer)).toMatchObject({ base, open: true, manage: { kind: "computer", id } });
      expect(paneRoute(managePaneHash(base, "agent", "keel"))).toMatchObject({ base, manage: { kind: "agent", id: "keel" } });
      expect(paneRoute(managePaneHash(base, "limits", id)).base).toBe(base);
    }
    // Opening a computer from the default Manage page needs an explicit source to distinguish it from old links.
    const agents = paneRoute("#/manage").base;
    expect(agents).toBe("#/manage?section=agents");
    expect(paneRoute(managePaneHash(agents, "computer", id)).base).toBe(agents);
    for (const legacy of ["#/manage", "#/manage?section=computers"]) {
      for (const kind of ["computer", "limits", "agent"] as const) {
        const target = kind === "agent" ? "keel" : id;
        const hash = managePaneHash(legacy, kind, target);
        expect(paneRoute(hash)).toMatchObject({ base: "#/computers", open: true, manage: { kind, id: target } });
      }
    }
    for (const pane of ["agent:", "computer:unknown", "agent:keel:more", "limits:bad", "/d/D-1"]) {
      expect(paneRoute("#/manage?pane=" + pane).open).toBe(false);
    }
  });

  it("opens no report panel of the retired Today page (T-1192)", () => {
    expect(paneRoute("#/today?day=2026-11-01&pane=hour-24").open).toBe(false);
    expect(paneRoute("#/today?pane=week").open).toBe(false);
    expect(paneRoute("#/board?pane=week").open).toBe(false);
  });

  it("ignores invalid or nested destinations and unrelated pages", () => {
    for (const hash of [`#/board?trace=${id}`, "#/board?pane=//example.org", "#/activity?pane=/t/nope",
      "#/activity?pane=/c/general%3Fdetails%3D1", "#/settings?pane=/d/D-2"]) {
      expect(paneRoute(hash).open).toBe(false);
    }
    expect(paneHref("#/board", "https://example.org")).toBeUndefined();
  });
});

describe("a channel's Board (T-913)", () => {
  it("keeps the channel when a Task opens beside it and when it closes", () => {
    expect(paneHref("#/board?home=heymoney", "#/t/T-8")).toBe("#/board?home=heymoney&task=T-8");
    expect(paneRoute("#/board?home=heymoney&task=T-8")).toMatchObject({ base: "#/board?home=heymoney", task: "T-8", open: true });
  });
});
