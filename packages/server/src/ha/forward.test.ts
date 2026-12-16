import { describe, expect, it } from "vitest";

import { mayForward, originForm } from "./forward.ts";

describe("originForm", () => {
  it("keeps a path and its query, and nothing that names another host (Codex security review on #489)", () => {
    expect(originForm("/daemon/connect")).toBe("/daemon/connect");
    expect(originForm("/api/runs?x=1&y=2")).toBe("/api/runs?x=1&y=2");
    expect(originForm("//evil.example.com:22/daemon/connect")).toBeUndefined();
    expect(originForm("http://evil.example.com/daemon/connect")).toBeUndefined();
    expect(originForm("evil.example.com:443")).toBeUndefined();
    expect(originForm("*")).toBeUndefined();
    expect(originForm(undefined)).toBeUndefined();
  });
});

describe("mayForward", () => {
  it("forwards a request once, or twice through a primary handing over, never back to a process it passed", () => {
    expect(mayForward({}, "http://a")).toBe(true);
    expect(mayForward({ "x-pier-forwarded": "http://b" }, "http://a")).toBe(true);
    expect(mayForward({ "x-pier-forwarded": "http://a" }, "http://a")).toBe(false);
    expect(mayForward({ "x-pier-forwarded": "http://b,http://c" }, "http://a")).toBe(false);
  });
});
