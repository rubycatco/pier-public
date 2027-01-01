/**
 * Runtime validation for the vocabulary in `@pier/shared/protocol`.
 *
 * Every schema is derived from the protocol's list, so a value can never be
 * valid here and unknown there. Server and daemon import this entry; the CLI
 * must not (it would pull Zod into its cold start).
 */

export { taskDecisionBodySchema } from "./taskWaiting.ts";

export * from "./docs.ts";
export * from "./agents.ts";
export { backgroundOutputQuerySchema } from "./background.ts";
export * from "./sidebar.ts";
export * from "./api.ts";
export * from "./manage.ts";
export * from "./panels.ts";
export { execRequestBodySchema, execStartFrameSchema, execStopBodySchema } from "./execs.ts";
export { runtimeExecSchema } from "./execSources.ts";
export * from "./tasks.ts";
export * from "./parse.ts";
export * from "./frames.ts";
export { ownersFeedback } from "./prFeedback.ts";
export { channelReposBodySchema } from "./repoPulls.ts";
