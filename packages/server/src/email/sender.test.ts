import { describe, expect, it, vi } from "vitest";

import { emailSenderFromEnv, resendSender } from "./sender.ts";

describe("emailSenderFromEnv", () => {
  it("is off with neither variable", () => {
    expect(emailSenderFromEnv({})).toBeUndefined();
    expect(emailSenderFromEnv({ PIER_EMAIL_RESEND_API_KEY: " ", PIER_EMAIL_FROM: "" })).toBeUndefined();
  });

  it("refuses one without the other", () => {
    expect(() => emailSenderFromEnv({ PIER_EMAIL_RESEND_API_KEY: "resend-test-key-not-a-real-one" })).toThrow(/together/);
    expect(() => emailSenderFromEnv({ PIER_EMAIL_FROM: "pier@example.com" })).toThrow(/together/);
  });

  it("checks the sender address", () => {
    const key = "resend-test-key-not-a-real-one";
    expect(() => emailSenderFromEnv({ PIER_EMAIL_RESEND_API_KEY: key, PIER_EMAIL_FROM: "not an address" })).toThrow(/PIER_EMAIL_FROM/);
    expect(emailSenderFromEnv({ PIER_EMAIL_RESEND_API_KEY: key, PIER_EMAIL_FROM: "pier@example.com" })).toBeDefined();
    expect(emailSenderFromEnv({ PIER_EMAIL_RESEND_API_KEY: key, PIER_EMAIL_FROM: "Pier <pier@example.com>" })).toBeDefined();
  });
});

describe("resendSender", () => {
  it("posts one plain-text message to Resend", async () => {
    const request = vi.fn<typeof fetch>(async () => new Response("{}", { status: 200 }));
    await resendSender("resend-test-key-not-a-real-one", "Pier <pier@example.com>", request).send({ to: "a@example.com", subject: "Hi", text: "Hello" });
    const [url, init] = request.mock.calls[0]!;
    expect(url).toBe("https://api.resend.com/emails");
    expect((init!.headers as Record<string, string>).authorization).toBe("Bearer resend-test-key-not-a-real-one");
    expect(JSON.parse(String(init!.body))).toEqual({ from: "Pier <pier@example.com>", to: ["a@example.com"], subject: "Hi", text: "Hello" });
  });

  it("throws when Resend refuses", async () => {
    const request = vi.fn<typeof fetch>(async () => new Response('{"message":"domain not verified"}', { status: 403 }));
    await expect(resendSender("resend-test-key-not-a-real-one", "pier@example.com", request).send({ to: "a@example.com", subject: "s", text: "t" }))
      .rejects.toThrow(/403.*domain not verified/);
  });
});
