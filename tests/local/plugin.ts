import { randomUUID } from "node:crypto";
import { basename, relative } from "node:path";
import type { Plugin } from "vitest/config";
import type { Reporter, Vitest } from "vitest/node";

import { inCI } from "../ciTimeouts.ts";
import { SMALL_RUN_MAX_FILES } from "../runSize.ts";
import { begin, readReport, reportPath, runResult, sameFiles, save, type Report, type Suite, version } from "./results.ts";
import { enter, localDirectory } from "./slots.ts";

export function queueTests(files: number, rerun: boolean): boolean {
  return !rerun && files > SMALL_RUN_MAX_FILES;
}

// Vitest 5 forwards --testTimeout to child projects but not --hookTimeout.
// Read and restore the limits on the projects that actually start workers.
type Limits = Report["timeouts"][string];

export function projectTimeouts(projects: readonly { name: string; config: Limits }[], original?: Report["timeouts"]): Report["timeouts"] {
  return Object.fromEntries(projects.map(({ name, config }) => {
    if (original) {
      const limits = original[name];
      if (!limits) throw new Error("The test projects changed. Run the full suite again.");
      config.testTimeout = limits.testTimeout;
      config.hookTimeout = limits.hookTimeout;
    }
    return [name, { testTimeout: config.testTimeout, hookTimeout: config.hookTimeout }];
  }));
}

async function fullRun(vitest: Vitest, count: number): Promise<boolean> {
  const config = vitest.config;
  if (config.testNamePattern || config.tagsFilter?.length || config.project.length || config.cliExclude?.length ||
    config.changed || config.related?.length || config.shard || config.cliOptions.lastFailed || config.cliOptions.dir) return false;
  // Vitest has already globbed the files. Asking for the unfiltered list reuses its cache.
  return count === (await vitest.globTestSpecifications()).length;
}

function localRun(vitest: Vitest, suite: Suite): Reporter {
  const { root } = vitest.config;
  const source = process.env.PIER_TEST_RETRY;
  const reserved = process.env.PIER_TEST_RESULT;
  const id = reserved ?? randomUUID();
  let slot: Awaited<ReturnType<typeof enter>> | undefined;
  let start: Pick<Report, "started" | "version" | "total" | "timeouts"> | undefined;

  return {
    async onTestRunStart(specs) {
      const queue = queueTests(specs.length, !!source);
      if (!source && !queue) return;
      const original = source ? readReport(root, source) : undefined;
      if (original) {
        const actual = specs.map((spec) => relative(root, spec.moduleId).replaceAll("\\", "/"));
        if (suite !== original.suite || !sameFiles(original.files.map(({ file }) => file), actual)) {
          throw new Error("The selected files no longer match the failures. Run the full suite again.");
        }
      }
      const task = root.match(/\bT-\d+\b/)?.[0] ?? basename(root);
      slot = await enter(localDirectory(), `${task} ${suite}`, !!source, id);
      if (source || await fullRun(vitest, specs.length)) {
        if (!reserved) begin(root, suite, id);
        const timeouts = projectTimeouts(vitest.projects, original?.timeouts);
        start = { started: new Date().toISOString(), version: version(root), total: specs.length, timeouts };
      }
    },
    onTestRunEnd(modules, errors, reason) {
      try {
        if (!start || !slot) return;
        const { waitMs, load, occupied } = slot;
        const { files, incomplete } = runResult(modules, errors, reason, start.total, !!source);
        const path = reportPath(root, id);
        save(path, { ...start, suite, endVersion: version(root), waitMs, load, occupied, files, incomplete });
        console.error(`Pier ${suite} results: ${path}`);
      } finally {
        slot?.leave();
      }
    },
  };
}

// Register after CLI reporter selection so even --reporter=dot queues. This runs
// once per project. Only the first installs the reporter on their common Vitest
// instance. Vitest awaits onTestRunStart before global setup builds WebKit/CLI.
export function localTests(suite: Suite): Plugin {
  return {
    name: "pier-local-tests",
    configureVitest({ project, vitest }) {
      if (inCI || vitest.config.watch || vitest.config.mergeReports) return;
      if (project === vitest.projects[0]) vitest.config.reporters.push(localRun(vitest, suite));
    },
  };
}
