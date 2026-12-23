// The page tests a machine without WebKit leaves out: said at the end of the run, which is green all the same
// (T-1604). In CI nothing is left out: a missing WebKit fails there (web/available.ts).
import type { Reporter, TestModule } from "vitest/node";

export class SkippedReporter implements Reporter {
  readonly #hasWebKit: () => Promise<boolean>;

  constructor(hasWebKit = async () => (await import("./web/available.ts")).hasWebKit) {
    this.#hasWebKit = hasWebKit;
  }

  async onTestRunEnd(modules: readonly TestModule[]): Promise<void> {
    const skipped = modules
      .filter((module) => module.project.name === "webkit")
      .map((module) => [...module.children.allTests("skipped")].length)
      .filter((count) => count > 0);
    if (skipped.length === 0 || (await this.#hasWebKit())) return;
    const tests = skipped.reduce((sum, count) => sum + count, 0);
    console.warn(`\nNot run: ${tests} page tests in ${skipped.length} files, because WebKit is not installed: pnpm exec playwright install webkit`);
  }
}
