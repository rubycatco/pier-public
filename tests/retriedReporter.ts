// Tests that failed and passed when run again (`retry`, set for the WebKit suites in CI). They let the run pass, so
// they are named where its reader looks: a warning on the check, and the job's summary (T-1391).
import { appendFileSync } from "node:fs";

import type { Reporter, TestCase } from "vitest/node";

/** A workflow command's message: `%`, carriage returns and newlines escaped as GitHub reads them. */
const escaped = (text: string): string => text.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");

export class RetriedReporter implements Reporter {
  readonly #passedOnRetry: string[] = [];
  readonly #summaryFile: string | undefined;

  /** `summaryFile`: where the job's summary is written, GitHub's by default. */
  constructor(summaryFile = process.env.GITHUB_STEP_SUMMARY) {
    this.#summaryFile = summaryFile;
  }

  onTestCaseResult(testCase: TestCase): void {
    if (testCase.result().state === "passed" && testCase.diagnostic()?.flaky === true) {
      this.#passedOnRetry.push(`${testCase.module.relativeModuleId} > ${testCase.fullName}`);
    }
  }

  onTestRunEnd(): void {
    if (this.#passedOnRetry.length === 0) return;
    for (const name of this.#passedOnRetry) console.log(`::warning title=Passed only when run again::${escaped(name)}`);
    if (this.#summaryFile === undefined || this.#summaryFile === "") return;
    appendFileSync(this.#summaryFile, `### Passed only when run again\n\n${this.#passedOnRetry.map((name) => `- ${name}`).join("\n")}\n`);
  }
}
