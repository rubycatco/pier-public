import { describe, expect, it } from "vitest";

import { cliFileName, cliInstallCommand, installScriptCommand } from "./cliInstall.ts";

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

describe("installScriptCommand", () => {
  it("fetches this server's install script and names this server to it", () => {
    expect(installScriptCommand("https://pier.example.com")).toBe("curl -fsSL https://pier.example.com/install.sh | sh -s -- https://pier.example.com");
    expect(installScriptCommand("http://127.0.0.1:3000")).toBe("curl -fsSL http://127.0.0.1:3000/install.sh | sh -s -- http://127.0.0.1:3000");
  });
});
