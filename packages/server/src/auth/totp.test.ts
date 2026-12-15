import { describe, expect, it } from "vitest";

import { base32Decode, base32Encode, generateTotpSecret, isTotpSecret, matchTotpStep, otpauthUri, stepAt, totpCode } from "./totp.ts";

// RFC 6238 Appendix B, SHA-1: the secret is the ASCII "12345678901234567890"; the RFC's codes are eight digits, the last six are ours.
const RFC_SECRET = Buffer.from("12345678901234567890");

describe("authenticator codes", () => {
  it("are the RFC 6238 test vectors cut to six digits", () => {
    for (const [seconds, code] of [[59, "287082"], [1_111_111_109, "081804"], [1_234_567_890, "005924"], [2_000_000_000, "279037"]] as const) {
      expect(totpCode(RFC_SECRET, stepAt(new Date(seconds * 1_000)))).toBe(code);
    }
  });

  it("are accepted one step either side of now, never for a step already used, and never two steps off", () => {
    const now = new Date(1_234_567_890_000);
    const step = stepAt(now);
    expect(matchTotpStep(RFC_SECRET, totpCode(RFC_SECRET, step), now, null)).toBe(step);
    expect(matchTotpStep(RFC_SECRET, totpCode(RFC_SECRET, step - 1), now, null)).toBe(step - 1);
    expect(matchTotpStep(RFC_SECRET, totpCode(RFC_SECRET, step + 1), now, null)).toBe(step + 1);
    expect(matchTotpStep(RFC_SECRET, totpCode(RFC_SECRET, step + 2), now, null)).toBeUndefined();
    expect(matchTotpStep(RFC_SECRET, totpCode(RFC_SECRET, step), now, step)).toBeUndefined();
    expect(matchTotpStep(RFC_SECRET, totpCode(RFC_SECRET, step + 1), now, step)).toBe(step + 1);
    expect(matchTotpStep(RFC_SECRET, ` ${totpCode(RFC_SECRET, step).slice(0, 3)} ${totpCode(RFC_SECRET, step).slice(3)}`, now, null)).toBe(step);
    expect(matchTotpStep(RFC_SECRET, "12345", now, null)).toBeUndefined();
  });

  it("come from secrets in base32 that round-trip, and from nothing else", () => {
    const secret = generateTotpSecret();
    expect(isTotpSecret(secret)).toBe(true);
    expect(base32Encode(base32Decode(secret)!)).toBe(secret);
    expect(base32Encode(Buffer.from("foobar"))).toBe("MZXW6YTBOI");
    expect(base32Decode("mzxw 6ytb oi==")?.toString()).toBe("foobar");
    expect(base32Decode("not base32!")).toBeUndefined();
    expect(isTotpSecret("MZXW6YTBOI")).toBe(false);
  });

  it("are set up in the app by an otpauth URI naming the issuer and account", () => {
    const uri = otpauthUri("Pier", "ada@pier.example.com", "JBSWY3DPEHPK3PXP");
    expect(uri).toBe("otpauth://totp/Pier:ada%40pier.example.com?secret=JBSWY3DPEHPK3PXP&issuer=Pier&algorithm=SHA1&digits=6&period=30");
  });
});
