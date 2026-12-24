import { describe, expect, it } from "vitest";

import {
  evaluateBundleBudget,
  isSharedAppUiModule,
  packageNameFromModuleId,
  parseEntryScriptsFromHtml,
  parsePrecacheManifestFromSw,
  shouldPrecacheShellPath,
  shouldPrecompressPath,
  vendorChunkName,
} from "./webBundle.ts";

describe("web bundle precache filtering", () => {
  it("precaches root shell files, JS/CSS assets, and only exact Latin WOFF2 fonts", () => {
    const included = [
      "/index.html",
      "/manifest.webmanifest",
      "/appearance.js",
      "/favicon.svg",
      "/icon-192.png",
      "/apple-touch-icon.png",
      "/assets/index-Abc123.js",
      "/assets/Board-Def456.js",
      "/assets/index-Ghi789.css",
      "/assets/nunito-sans-latin-wght-normal-IvpUvPa2.woff2",
      "/assets/nunito-sans-latin-wght-italic-DKUSOBgV.woff2",
      "/assets/fraunces-latin-wght-normal-DMe4EKeb.woff2",
      "/assets/ioskeley-mono-latin-400-normal-DMJ8VG8y.woff2",
      "/assets/ioskeley-mono-latin-500-normal-DSY6xOcd.woff2",
    ];
    for (const path of included) {
      expect(shouldPrecacheShellPath(path), path).toBe(true);
    }

    const excluded = [
      "/sw.js",
      "/assets/index-Abc123.js.br",
      "/assets/index-Abc123.js.gz",
      "/assets/index-Abc123.js.map",
      "/assets/ioskeley-mono-latin-400-normal-CvHOgSBP.woff",
      // `-latin-ext-` contains `-latin-` as a prefix and must NOT match the Latin-only filter.
      "/assets/nunito-sans-latin-ext-wght-normal-CIII54If.woff2",
      "/assets/nunito-sans-latin-ext-wght-italic-QwKXLQRc.woff2",
      "/assets/ioskeley-mono-latin-ext-400-normal-BmRBH3aV.woff2",
      "/assets/fraunces-latin-ext-wght-normal-BVZ5su8S.woff2",
      "/assets/nunito-sans-cyrillic-wght-normal-BAAhND-U.woff2",
      "/assets/nunito-sans-cyrillic-ext-wght-normal-d45eAU9y.woff2",
      "/assets/nunito-sans-greek-wght-normal-CmyJS8uq.woff2",
      "/assets/nunito-sans-vietnamese-wght-normal-Dg1JeJN0.woff2",
      "/nested/other.html",
    ];
    for (const path of excluded) {
      expect(shouldPrecacheShellPath(path), path).toBe(false);
    }
  });

  it("precompresses only compressible text/code assets and skips binary fonts, images, and sidecars", () => {
    for (const path of [
      "/index.html",
      "/sw.js",
      "/manifest.webmanifest",
      "/appearance.js",
      "/favicon.svg",
      "/assets/index-Abc123.js",
      "/assets/index-Ghi789.css",
    ]) {
      expect(shouldPrecompressPath(path), path).toBe(true);
    }
    for (const path of [
      "/icon-192.png",
      "/apple-touch-icon.png",
      "/assets/nunito-sans-latin-wght-normal-IvpUvPa2.woff2",
      "/assets/index-Abc123.js.br",
      "/assets/index-Abc123.js.gz",
      "index.html",
    ]) {
      expect(shouldPrecompressPath(path), path).toBe(false);
    }
  });
});

describe("vendor chunk classification", () => {
  it("extracts package names across pnpm and standard node_modules paths", () => {
    expect(packageNameFromModuleId("/repo/node_modules/.pnpm/react-dom@19.3.1/node_modules/react-dom/client.js")).toBe(
      "react-dom",
    );
    expect(
      packageNameFromModuleId("/repo/node_modules/.pnpm/@base-ui+react@1.9.0/node_modules/@base-ui/react/menu/index.js"),
    ).toBe("@base-ui/react");
    expect(packageNameFromModuleId("C:\\repo\\node_modules\\@tanstack\\react-query\\build\\index.js")).toBe(
      "@tanstack/react-query",
    );
    expect(packageNameFromModuleId("/repo/packages/web/src/ui/Conversation.tsx")).toBeNull();
  });

  it("splits eager vendor families while leaving CodeMirror, Pele, and app code untouched", () => {
    expect(vendorChunkName("/x/node_modules/react/index.js")).toBe("vendor-react");
    expect(vendorChunkName("/x/node_modules/react-dom/client.js")).toBe("vendor-react");
    expect(vendorChunkName("/x/node_modules/@base-ui/react/dialog/index.js")).toBe("vendor-ui");
    expect(vendorChunkName("/x/node_modules/@base-ui/react/select/root/SelectRoot.mjs")).toBe("vendor-select");
    expect(vendorChunkName("/x/node_modules/@base-ui/react/combobox/root/AriaCombobox.mjs")).toBe("vendor-select");
    expect(vendorChunkName("/x/node_modules/@floating-ui/dom/dist/index.mjs")).toBe("vendor-ui");
    expect(vendorChunkName("/x/node_modules/@tanstack/query-core/build/modern/index.js")).toBe("vendor-query");
    expect(vendorChunkName("/x/node_modules/react-markdown/index.js")).toBe("vendor-markdown");
    expect(vendorChunkName("/x/node_modules/micromark-core-commonmark/lib/index.js")).toBe("vendor-markdown");
    expect(vendorChunkName("/x/node_modules/remark-gfm/lib/index.js")).toBe("vendor-markdown");

    // Lazy-only libraries and own code must return null so they stay in their lazy/app chunks.
    expect(vendorChunkName("/x/node_modules/@codemirror/view/dist/index.js")).toBeNull();
    expect(vendorChunkName("/x/node_modules/@lezer/markdown/dist/index.js")).toBeNull();
    expect(vendorChunkName("/x/node_modules/codemirror/dist/index.js")).toBeNull();
    expect(vendorChunkName("/x/node_modules/pele/dist/pele.global.js")).toBeNull();
    expect(vendorChunkName("/repo/packages/web/src/ui/Workspace.tsx")).toBeNull();
  });

  it("identifies cross-route shared app UI modules without capturing entry-only or page-only modules", () => {
    expect(isSharedAppUiModule("/repo/packages/web/src/agents/agentUsage.ts")).toBe(true);
    expect(isSharedAppUiModule("/repo/packages/web/src/mobileSidebar.ts")).toBe(true);
    expect(isSharedAppUiModule("/repo/packages/web/src/messages/repoPullLine.ts")).toBe(true);
    expect(isSharedAppUiModule("/repo/packages/web/src/messages/threadSignals.ts")).toBe(true);
    expect(isSharedAppUiModule("/repo/packages/web/src/sync/queryRefresh.ts")).toBe(false);
    expect(isSharedAppUiModule("/repo/packages/web/src/ui/SidePane.tsx")).toBe(true);
    expect(isSharedAppUiModule("/repo/packages/web/src/ui/LazySlot.tsx")).toBe(true);
    expect(isSharedAppUiModule("C:\\repo\\packages\\shared\\src\\protocol\\panels.ts")).toBe(true);
    // The session reads it too.
    expect(isSharedAppUiModule("/repo/packages/shared/src/protocol/tldr.ts")).toBe(false);
    expect(isSharedAppUiModule("/repo/packages/web/src/ui/Workspace.tsx")).toBe(false);
    expect(isSharedAppUiModule("/repo/packages/web/src/ui/LazyRoutes.tsx")).toBe(false);
    expect(isSharedAppUiModule("/repo/packages/web/src/ui/Board.tsx")).toBe(false);
  });
});

describe("HTML and Service Worker manifest parsers and budget checks", () => {
  it("parses entry script and modulepreload chunks from index.html", () => {
    const html = [
      '<!doctype html><html><head>',
      '<script type="module" crossorigin src="/assets/index-111.js"></script>',
      '<link rel="modulepreload" crossorigin href="/assets/vendor-react-222.js">',
      '<link rel="modulepreload" crossorigin href="/assets/vendor-ui-333.js">',
      '<link rel="stylesheet" crossorigin href="/assets/index-444.css">',
      "</head></html>",
    ].join("");
    expect(parseEntryScriptsFromHtml(html)).toEqual({
      entryScript: "/assets/index-111.js",
      preloadedScripts: ["/assets/vendor-react-222.js", "/assets/vendor-ui-333.js"],
      stylesheets: ["/assets/index-444.css"],
    });
  });

  it("parses precache manifest paths from minified sw.js", () => {
    const swSplit = 'var P=`/assets/index-1.js,/index.html,/manifest.webmanifest`.split(`,`);';
    expect(parsePrecacheManifestFromSw(swSplit)).toEqual([
      "/assets/index-1.js",
      "/index.html",
      "/manifest.webmanifest",
    ]);

    const swArray = 'var P=["/assets/index-1.js","/index.html","/manifest.webmanifest"];';
    expect(parsePrecacheManifestFromSw(swArray)).toEqual([
      "/assets/index-1.js",
      "/index.html",
      "/manifest.webmanifest",
    ]);
  });

  it("flags budget overruns and unexpected precached font subsets", () => {
    const violations = evaluateBundleBudget(
      {
        entryScriptPath: "/assets/index-1.js",
        entryScriptBytes: 600_000,
        entryScriptBrotliBytes: 70_000,
        initialJsPaths: ["/assets/index-1.js", "/assets/vendor-react-2.js"],
        initialJsTotalBytes: 1_500_000,
        initialJsBrotliBytes: 420_000,
        initialCssTotalBytes: 500_000,
        initialCssBrotliBytes: 60_000,
        precachedFonts: [
          { path: "/assets/nunito-sans-latin-wght-normal-a.woff2", bytes: 50_000 },
          { path: "/assets/nunito-sans-latin-ext-wght-normal-b.woff2", bytes: 35_000 },
          { path: "/assets/fraunces-latin-wght-italic-c.woff2", bytes: 52_000 },
        ],
      },
      {
        maxEntryScriptBytes: 550_000,
        maxEntryScriptBrotliBytes: 50_000,
        maxInitialJsTotalBytes: 1_300_000,
        maxInitialJsBrotliBytes: 360_000,
        maxInitialCssTotalBytes: 480_000,
        maxInitialCssBrotliBytes: 55_000,
        expectedPrecachedFontCount: 5,
        maxPrecachedFontBytes: 120_000,
      },
    );
    expect(violations).toHaveLength(9);
    expect(violations).toContain("Initial channel-page CSS is 500000 bytes, exceeding the 480000-byte budget.");
    expect(violations).toContain("Precompressed initial channel-page CSS is 60000 bytes, exceeding the 55000-byte budget.");
    expect(violations.some((line) => line.includes("Entry script"))).toBe(true);
    expect(violations.some((line) => line.includes("Precompressed entry script"))).toBe(true);
    expect(violations.some((line) => line.includes("Initial channel-page JS"))).toBe(true);
    expect(violations.some((line) => line.includes("Precompressed initial channel-page JS"))).toBe(true);
    expect(violations.some((line) => line.includes("expected 5"))).toBe(true);
    expect(violations.some((line) => line.includes("Non-Latin font"))).toBe(true);
    expect(violations.some((line) => line.includes("precached fonts total"))).toBe(true);
  });
});
