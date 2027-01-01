/**
 * Runs and what is asked of them: the live Runs, the machines' background processes, a Run's transcript, side
 * questions (runs/sideQuestions.ts), stopping a Run, and the debug routes that say what messages led to
 * (runs/wakeTraces.ts, runs/debugReport.ts).
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Hono } from "hono";

import {
  backgroundOutputQuerySchema,
  debugReportBodySchema,
  parseWith,
  runLogsQuerySchema,
  sideQuestionBodySchema,
  sideQuestionQuerySchema,
  wakeTracesQuerySchema,
} from "@pier/shared/core";
import {
  BACKGROUND_OUTPUT_LIMITS,
  DEBUG_REPORT_PATH,
  type MessageTraceResponse,
  type RunsResponse,
  type ServerDebugReport,
  type WakeTracesResponse,
} from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import {
  BackgroundNotFoundError,
  InvalidRequestError,
  RunNotFoundError,
  RunnerUnavailableError,
  SideQuestionNotFoundError,
  SideQuestionUnavailableError,
} from "../errors.ts";
import { stopPanelRunAsked } from "../panels/panelView.ts";
import { debugReport } from "../runs/debugReport.ts";
import { listLiveRuns } from "../runs/listLiveRuns.ts";
import { stopRunAsked } from "../runs/stopRun.ts";
import { listTraces, parseTraceCursor, requireTraceReader, traceOfMessage } from "../runs/wakeTraces.ts";
import type { AppDependencies } from "./app.ts";
import { beforeParsing, errorBody, jsonBody, valid, type Env } from "./requestHelpers.ts";

export function serveRuns(
  app: Hono<Env>,
  { db, now, runActivity, waitingWakes, isRunnerOnline, runnerPauses, background, runLogs, sideQuestions, panels, execs, onRunEnded, onRunsChanged }: {
    readonly db: DbPool;
    readonly now: () => Date;
    readonly runActivity: AppDependencies["runActivity"];
    readonly waitingWakes: AppDependencies["waitingWakes"];
    readonly isRunnerOnline: AppDependencies["isRunnerOnline"];
    readonly runnerPauses: AppDependencies["runnerPauses"];
    readonly background: AppDependencies["background"];
    readonly runLogs: AppDependencies["runLogs"];
    readonly sideQuestions: AppDependencies["sideQuestions"];
    readonly panels?: AppDependencies["panels"];
    readonly execs?: AppDependencies["execs"];
    readonly onRunEnded: AppDependencies["onRunEnded"];
    readonly onRunsChanged?: (() => void) | undefined;
  },
): void {
  app.get("/api/runs", async (c) => {
    const [live, processes] = await Promise.all([
      listLiveRuns(db, c.var.actor, {
        localOnly: c.req.query("local") === "true",
        runActivity,
        waitingWakes,
        ...(isRunnerOnline === undefined ? {} : { isRunnerOnline }),
        ...(runnerPauses === undefined ? {} : { isRunnerHeld: (runnerId: string) => !runnerPauses.acceptsWork(runnerId) }),
      }),
      background?.inConversations(c.var.actor) ?? [],
    ]);
    return c.json({ ...live, ...(processes.length === 0 ? {} : { background: processes }) } satisfies RunsResponse);
  });

  app.get("/api/background", async (c) => c.json(background === undefined ? { processes: [] } : await background.list(c.var.actor)));

  app.post("/api/background/:id/stop", async (c) => {
    if (background === undefined) throw new BackgroundNotFoundError(c.req.param("id"));
    const stopped = await background.stop(c.var.actor, c.req.param("id"));
    return c.json({ stopping: true, process: stopped });
  });

  app.get("/api/background/:id/output", async (c) => {
    c.header("Cache-Control", "no-store");
    const { lines } = valid(parseWith(backgroundOutputQuerySchema, c.req.query()));
    if (background === undefined) throw new BackgroundNotFoundError(c.req.param("id"));
    return c.json(await background.output(c.var.actor, c.req.param("id"), lines ?? BACKGROUND_OUTPUT_LIMITS.lines));
  });

  app.get("/api/runs/:id/logs", async (c) => {
    const { after } = valid(parseWith(runLogsQuerySchema, c.req.query()));
    if (runLogs === undefined) throw new RunnerUnavailableError("This server reads no transcripts.");
    return c.json(await runLogs.read(c.var.actor, c.req.param("id"), after));
  });

  // A question to a Run's agent, answered from a copy of its conversation (runs/sideQuestions.ts).
  app.post("/api/runs/:id/side-questions", async (c) => {
    const { question } = valid(parseWith(sideQuestionBodySchema, await jsonBody(c.req)));
    if (sideQuestions === undefined) throw new SideQuestionUnavailableError("This server asks no side questions.");
    return c.json(await sideQuestions.ask(c.var.actor, c.req.param("id"), question), 202);
  });

  app.get("/api/side-questions/:id", async (c) => {
    const { wait } = valid(parseWith(sideQuestionQuerySchema, c.req.query()));
    if (sideQuestions === undefined) throw new SideQuestionNotFoundError(c.req.param("id"));
    return c.json(await sideQuestions.read(c.var.actor, c.req.param("id"), wait ?? 0));
  });

  app.post("/api/runs/:id/stop", async (c) => {
    const id = c.req.param("id");
    try {
      const ended = await db.transaction((tx) => stopRunAsked(tx, c.var.actor, id));
      onRunEnded?.(ended);
      return c.json({ stopped: true, run_id: ended.id });
    } catch (error) {
      if (!(error instanceof RunNotFoundError)) throw error;
      const stoppedPanel = await stopPanelRunAsked(db, c.var.actor, id, now());
      if (stoppedPanel === undefined) throw error;
      if (stoppedPanel.handsOver === true) {
        await execs?.stopOne(stoppedPanel);
        onRunsChanged?.();
        return c.json({ stopped: true, run_id: stoppedPanel.id });
      }
      if (stoppedPanel.runnerId !== null) {
        panels?.stopRuns([{ runnerId: stoppedPanel.runnerId, panelRunId: stoppedPanel.id }], "requested");
      }
      onRunsChanged?.();
      await panels?.settleAfterStop(stoppedPanel.panelId);
      return c.json({ stopped: true, run_id: stoppedPanel.id });
    }
  });

  // What messages led to: whom they woke, what waits and why, what Runs did (runs/wakeTraces.ts). Owner and agents.
  app.get("/api/debug/messages/:id/trace", async (c) => {
    const id = c.req.param("id");
    const trace = await traceOfMessage(db, c.var.actor, id);
    if (trace === undefined) return c.json(errorBody("NOT_FOUND", `No message ${id} was found.`), 404);
    const response: MessageTraceResponse = trace;
    return c.json(response);
  });

  app.get("/api/debug/traces", beforeParsing(requireTraceReader), async (c) => {
    const query = valid(parseWith(wakeTracesQuerySchema, c.req.query()));
    const before = query.before === undefined ? undefined : parseTraceCursor(query.before);
    if (query.before !== undefined && before === undefined) throw new InvalidRequestError("`before` is not a cursor this server gave.");
    const response: WakeTracesResponse = await listTraces(db, c.var.actor, {
      agentHandle: query.agent,
      conversationId: query.conversation_id,
      runId: query.run_id,
      before,
      limit: query.limit ?? 100,
    });
    return c.json(response);
  });

  // `pier debug report`: what the server knows of the agent asking, as far as everyone may see it (runs/debugReport.ts).
  app.post(DEBUG_REPORT_PATH, async (c) => {
    const body = valid(parseWith(debugReportBodySchema, await jsonBody(c.req)));
    const response: ServerDebugReport = await debugReport(db, c.var.actor, body, now());
    return c.json(response);
  });
}
