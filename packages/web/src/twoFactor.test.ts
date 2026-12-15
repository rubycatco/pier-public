import { describe, expect, it } from "vitest";

import { ApiError } from "./api/client.ts";
import { asksForCode, codeProblem, codeReady, groupedSecret, qrPath, recoveryCodesFile, recoveryCodesNote, typedCode } from "./twoFactor.ts";

const fallback = () => "fallback";

describe("two-factor sign-in on the page", () => {
  it("asks for the code only when the server says so, and shows the server's word on a wrong code or a limit", () => {
    expect(asksForCode(new ApiError(401, "SECOND_FACTOR_REQUIRED", "Type the code"))).toBe(true);
    expect(asksForCode(new ApiError(401, "UNAUTHENTICATED", "Wrong"))).toBe(false);
    expect(asksForCode(new Error("x"))).toBe(false);
    expect(codeProblem(new ApiError(401, "UNAUTHENTICATED", "That code is not right."), fallback)).toBe("That code is not right.");
    expect(codeProblem(new ApiError(429, "TOO_MANY_ATTEMPTS", "Too many."), fallback)).toBe("Too many.");
    expect(codeProblem(new ApiError(0, "SERVER_UNREACHABLE", "x"), fallback)).toBe("fallback");
  });

  it("sends six digits without spaces, a recovery code as typed, and nothing shorter", () => {
    expect(typedCode(" 123 456 ")).toBe("123456");
    expect(typedCode(" abcd-efgh-jklm-npqr ")).toBe("abcd-efgh-jklm-npqr");
    expect(codeReady("123 456")).toBe(true);
    expect(codeReady("12345")).toBe(false);
    expect(codeReady("ABCD-EFGH-JKLM-NPQR")).toBe(true);
    expect(codeReady("ABCD-EFGH")).toBe(false);
  });

  it("says how many recovery codes are left, warns when few, and nothing while it is off", () => {
    expect(recoveryCodesNote(null)).toBeUndefined();
    expect(recoveryCodesNote(undefined)).toBeUndefined();
    expect(recoveryCodesNote(10)).toBe("10 recovery codes left.");
    expect(recoveryCodesNote(1)).toBe("1 recovery code left. Make new ones soon.");
    expect(recoveryCodesNote(0)).toMatch(/^No recovery codes left/);
  });

  it("writes the codes to a file that names the account, and groups the secret for typing", () => {
    const file = recoveryCodesFile("ada", "pier.example.com", ["AAAA-BBBB-CCCC-DDDD", "EEEE-FFFF-GGGG-HHHH"]);
    expect(file.split("\n")[0]).toBe("Pier recovery codes for @ada on pier.example.com");
    expect(file).toContain("AAAA-BBBB-CCCC-DDDD\nEEEE-FFFF-GGGG-HHHH\n");
    expect(groupedSecret("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP")).toBe("JBSW Y3DP EHPK 3PXP JBSW Y3DP EHPK 3PXP");
  });

  it("draws a square for each dark module of a QR code", () => {
    expect(qrPath([[true, false], [false, true]])).toBe("M0 0h1v1h-1zM1 1h1v1h-1z");
  });
});
