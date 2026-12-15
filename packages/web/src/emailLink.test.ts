import { describe, expect, it } from "vitest";

import { emailLinkOf } from "./emailLink.ts";

describe("emailLinkOf", () => {
  it("reads the two links the server emails", () => {
    expect(emailLinkOf("#reset-password=abc.DEF_-1")).toEqual({ kind: "reset", token: "abc.DEF_-1" });
    expect(emailLinkOf("#verify-email=abc.def")).toEqual({ kind: "verify", token: "abc.def" });
  });

  it("leaves every other page alone", () => {
    expect(emailLinkOf("")).toBeUndefined();
    expect(emailLinkOf("#general:3")).toBeUndefined();
    expect(emailLinkOf("#reset-password=")).toBeUndefined();
    expect(emailLinkOf("#reset-password=a b")).toBeUndefined();
  });
});
