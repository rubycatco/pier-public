/**
 * Wire-level vocabulary shared by every Pier package.
 *
 * This entry must stay free of dependencies: the `pier` CLI imports it on every
 * invocation, and its cold start is budgeted. Each list is the single definition
 * of its domain; `@pier/shared/core` derives Zod schemas from these lists and the
 * server derives its CHECK constraints from them.
 *
 * Vocabularies arrive with the steps that build their tables (docs/DESIGN.md §3):
 * Tasks are in `tasks.ts`, Docs in `docs.ts`, attachments in `attachments.ts`.
 */

export { LOCAL_VERSION_PATH, underServer } from "./releases.ts";
export type { BuildVersion, DiscoveryResponse, ChangelogResponse, VersionReport } from "./releases.ts";

export * from "./vocabulary.ts";

// --- HTTP API (JSON, snake_case on the wire) ---

export * from "./apiErrors.ts";
export * from "./conversations.ts";
export * from "./inbox.ts";
export * from "./runs.ts";
export * from "./actors.ts";
export * from "./attachments.ts";
export * from "./webSession.ts";
export * from "./avatar.ts";
export * from "./awayRuns.ts";
export * from "./background.ts";
export * from "./claudeAccounts.ts";
export * from "./commands.ts";
export * from "./daemonFrames.ts";
export * from "./runLease.ts";
export * from "./prFeedback.ts";
export * from "./releaseWatch.ts";
export * from "./repoItems.ts";
export * from "./githubItems.ts";
export * from "./repoPulls.ts";
export * from "./debugReport.ts";
export * from "./docMerge.ts";
export * from "./docOutline.ts";
export * from "./docPassage.ts";
export * from "./docs.ts";
export * from "./later.ts";
export * from "./links.ts";
export * from "./manage.ts";
export * from "./mentions.ts";
export * from "./obligations.ts";
export * from "./outcome.ts";
export * from "./panels.ts";
export * from "./execs.ts";
export * from "./sidebar.ts";
export * from "./refs.ts";
export * from "./requests.ts";
export * from "./memory.ts";
export * from "./requestTiming.ts";
export * from "./runtimeLogins.ts";
export * from "./runtimeUsage.ts";
export * from "./taskQuestions.ts";
export * from "./tasks.ts";
export * from "./heldUp.ts";
export * from "./ball.ts";
export * from "./taskView.ts";
export * from "./text.ts";
export * from "./tldr.ts";
export * from "./traces.ts";
export * from "./usage.ts";
export * from "./wakes.ts";
export * from "./webEvents.ts";

export { PUSH_OUTCOMES } from "./webPush.ts";
export type { PierPush, PushOpen, PushOutcome, PushOutcomes, PushRegistration, PushSettings } from "./webPush.ts";
