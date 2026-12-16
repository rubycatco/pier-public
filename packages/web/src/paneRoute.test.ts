import { describe, expect, it } from "vitest";
import { detailHash, managePaneHash, paneHref, paneRoute, traceHash } from "./paneRoute.ts";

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
    expect(paneHref("#/board?by=work", "#/t/T-8")).toBe("#/board?by=work&task=T-8");
    expect(paneRoute("#/board?by=work&task=T-8")).toMatchObject({ base: "#/board?by=work", open: true, task: "T-8" });
  });

  it("recovers the source, the destination section or reply and the trace after a reload", () => {
    const base = "#/d/D-9?section=a";
    const doc = detailHash(base, "#/d/D-2?section=x%20y");
    expect(paneRoute(traceHash(doc, id))).toMatchObject({
      base, trace: id, withoutTrace: doc, detail: { kind: "doc", ref: "D-2", section: "x y" },
    });
    expect(paneRoute(paneHref("#/activity", "#/c/desk%3A3?m=2")!)).toMatchObject({
      base: "#/activity", detail: { target: "#desk:3", message: 2 },
    });
    expect(paneRoute(paneHref(base, "#/t/T-8")!)).toMatchObject({ base, task: "T-8", detail: undefined });
    expect(paneRoute(traceHash("#/board?task=T-8", id))).toMatchObject({
      base: "#/board", task: "T-8", trace: id, withoutTrace: "#/board?task=T-8",
    });
  });

  it("keeps Manage sections and pairing links when switching from a computer to its agents or limits", () => {
    for (const base of ["#/manage", "#/manage?section=computers", "#/pair/ABC-123"]) {
      const computer = managePaneHash(base, "computer", id);
      expect(paneHref(base, computer)).toBe(computer);
      expect(paneRoute(computer)).toMatchObject({ base, open: true, manage: { kind: "computer", id } });
      expect(paneRoute(managePaneHash(base, "agent", "keel"))).toMatchObject({ base, manage: { kind: "agent", id: "keel" } });
      expect(paneRoute(managePaneHash(base, "limits", id)).base).toBe(base);
    }
    for (const pane of ["agent:", "computer:unknown", "agent:keel:more", "limits:bad", "/d/D-1"]) {
      expect(paneRoute("#/manage?pane=" + pane).open).toBe(false);
    }
  });

  it("keeps the selected day when switching reports, computers, agents and Tasks", () => {
    const base = "#/today?day=2026-11-01";
    const hash = base + "&pane=hour-24";
    expect(paneHref(base, "#/today?pane=hour-24")).toBe(hash);
    expect(paneRoute(hash)).toMatchObject({ base, today: "hour-24", open: true });
    expect(paneRoute(paneHref(base, "#/t/T-1")!)).toMatchObject({ base, task: "T-1" });
    expect(paneRoute(paneHref(base, managePaneHash(base, "computer", id))!)).toMatchObject({ base, manage: { kind: "computer", id } });
    expect(paneRoute(managePaneHash(base, "agent", "kai")).manage?.id).toBe("kai");
    expect(paneRoute(base + "&pane=hour-25").open).toBe(false);
    expect(paneRoute("#/board?pane=week").open).toBe(false);
  });

  it("ignores invalid or nested destinations and unrelated pages", () => {
    for (const hash of ["#/board?trace=broken", "#/board?pane=//example.org", "#/activity?pane=/t/nope",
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
