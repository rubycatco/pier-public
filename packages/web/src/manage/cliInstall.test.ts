import { describe, expect, it } from "vitest";

import { cliFileName, cliInstallCommand } from "./cliInstall.ts";

describe("cliInstallCommand", () => {
  it("installs the file the page saves, logs in to this server, then installs the service", () => {
    const target = { version: "0.1.0" };
    expect(cliFileName(target)).toBe("pier-0.1.0.tgz");
    expect(cliInstallCommand(target, "https://pier.example.com")).toBe(
      "npm install --global ~/Downloads/pier-0.1.0.tgz && PIER_URL=https://pier.example.com pier daemon login && pier daemon install",
    );
  });

  it("quotes a server address the shell would split or expand", () => {
    expect(cliInstallCommand({ version: "1.2.3" }, "http://127.0.0.1:3000")).toContain("PIER_URL=http://127.0.0.1:3000 pier");
    expect(cliInstallCommand({ version: "1.2.3" }, "https://x.example/$(id)")).toContain("PIER_URL='https://x.example/$(id)' pier");
    expect(cliInstallCommand({ version: "1.2.3" }, "https://x.example/a'b")).toContain(`PIER_URL='https://x.example/a'\\''b' pier`);
  });
});
