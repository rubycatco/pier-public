/**
 * Tasks: listing and creating them, reading one and its flow, changing, reopening, deciding and answering one, and
 * recording its workspace. The trends route (taskTrendsRoutes.ts) is installed here before `GET /api/tasks/:ref`,
 * where it always was.
 *
 * These routes come after the `/api/*` sign-in, so each has an actor.
 */

import type { Hono } from "hono";

import {
  createTaskBodySchema,
  listTasksQuerySchema,
  parseWith,
  recordTaskWorkspaceBodySchema,
  reopenTaskBodySchema,
  taskAnswerBodySchema,
  taskDecisionBodySchema,
  taskModelsQuerySchema,
  updateTaskBodySchema,
} from "@pier/shared/core";
import { SEEN_MESSAGE_IDS_HEADER, SEEN_UP_TO_SEQ_HEADER, type TaskModelsResponse, type TaskResponse } from "@pier/shared/protocol";

import type { DbPool } from "../db/client.ts";
import { docChangesOfTask } from "../docs/docChanges.ts";
import { computerOfTask } from "../runs/taskComputer.ts";
import { toMessageDto } from "../messages/queries.ts";
import { AnswerNotTakenUpError, recordRefusal } from "../tasks/answerTakenUp.ts";
import { answerTask } from "../tasks/answerTask.ts";
import { modelsToChoose } from "../tasks/chooseModel.ts";
import { createTask } from "../tasks/createTask.ts";
import { decideTask } from "../tasks/decideTask.ts";
import { listTasks } from "../tasks/listTasks.ts";
import { checkPrsBeforeDone } from "../tasks/taskPrs.ts";
import type { LiveReleases } from "../release.ts";
import { getTask, withTaskRelease } from "../tasks/taskView.ts";
import { updateTask } from "../tasks/updateTask.ts";
import { asksToChangePause } from "../tasks/waitingAction.ts";
import { recordWorkspace } from "../tasks/workspaces.ts";
import { WAKES_UNCHANGED } from "../wakes/wakes.ts";
import type { AppDependencies } from "./app.ts";
import type { DocsRoutesOptions } from "./docsRoutes.ts";
import { jsonBody, parseSeenCursor, valid, type Env } from "./requestHelpers.ts";
import { serveTaskTrends } from "./taskTrendsRoutes.ts";

export function serveTasks(
  app: Hono<Env>,
  {
    db,
    now,
    liveReleases,
    runActivity,
    waitingWakes,
    taskPrs,
    runnerPauses,
    onTaskChanged,
    onMessageSent,
    onDocChanged,
    onRunEnded,
    onActorsChanged,
    notWokenBy,
    wakeDepthLimit,
  }: {
    readonly db: DbPool;
    readonly now: () => Date;
    readonly liveReleases: () => LiveReleases;
    readonly runActivity: AppDependencies["runActivity"];
    readonly waitingWakes: AppDependencies["waitingWakes"];
    readonly taskPrs: AppDependencies["taskPrs"];
    readonly runnerPauses: AppDependencies["runnerPauses"];
    readonly onTaskChanged: AppDependencies["onTaskChanged"];
    readonly onMessageSent: AppDependencies["onMessageSent"];
    readonly onDocChanged: AppDependencies["onDocChanged"];
    readonly onRunEnded: AppDependencies["onRunEnded"];
    readonly onActorsChanged: AppDependencies["onActorsChanged"];
    /** `not_woken` for an answer: see `createApp`. */
    readonly notWokenBy: DocsRoutesOptions["notWokenBy"];
    readonly wakeDepthLimit: number;
  },
): void {
  app.get("/api/tasks", async (c) => {
    const query = valid(parseWith(listTasksQuerySchema, c.req.query()));
    return c.json(await listTasks(db, c.var.actor, query, { runActivity, waitingWakes, releases: liveReleases() }));
  });

  app.post("/api/tasks", async (c) => {
    const body = valid(parseWith(createTaskBodySchema, await jsonBody(c.req)));
    const { change, notWoken } = await db.transaction(async (tx) => {
      const made = await createTask(tx, c.var.actor, body);
      return { change: made, notWoken: await notWokenBy(tx, made.wakingEventIds ?? []) };
    });
    if (change.replayed) {
      return c.json({ task: withTaskRelease(change.task, liveReleases()), replayed: true } satisfies TaskResponse, 200);
    }
    onTaskChanged?.(change);
    // Its brief is a message like any other: those it names hear of it.
    if (change.said !== undefined) onMessageSent?.(change.said, WAKES_UNCHANGED);
    // So is what it said where it came from.
    if (change.projection !== undefined) onMessageSent?.(change.projection, WAKES_UNCHANGED);
    // The Doc its number was appended to changed as by `pier doc edit`.
    const doc = change.docChange?.doc;
    if (change.docChange !== undefined && doc !== undefined) {
      onMessageSent?.(change.docChange.event, WAKES_UNCHANGED);
      onDocChanged?.(undefined, { ref: doc.ref, conversationId: doc.conversation_id });
    }
    const response: TaskResponse = {
      task: withTaskRelease(change.task, liveReleases()),
      ...(doc === undefined ? {} : { appended_to: { doc: doc.ref, version: doc.version } }),
      ...notWoken,
    };
    return c.json(response, 201);
  });

  // What a Task, or one that is to be made, may be written with. Asked when somebody is about to choose, as it is long.
  app.get("/api/task-models", async (c) => {
    const query = valid(parseWith(taskModelsQuerySchema, c.req.query()));
    c.header("Cache-Control", "no-store");
    return c.json((await db.transaction((tx) => modelsToChoose(tx, c.var.actor.id, query))) satisfies TaskModelsResponse);
  });

  serveTaskTrends(app, { db, now }); // Before `/:ref`, which would take `day`.
  app.get("/api/tasks/:ref", async (c) => {
    const task = await getTask(db, c.var.actor.id, c.req.param("ref"), { runActivity, waitingWakes, releases: liveReleases() });
    const docChanges = await docChangesOfTask(db, c.var.actor.id, task.id);
    const computer = await computerOfTask(db, task.id);
    const response: TaskResponse = { task: { ...task, ...(docChanges.length === 0 ? {} : { doc_changes: docChanges }), ...(computer === undefined ? {} : { computer }) } };
    return c.json(response);
  });

  app.patch("/api/tasks/:ref", async (c) => {
    const body = valid(parseWith(updateTaskBodySchema, await jsonBody(c.req)));
    // A Task is done once its work is merged: its open pull requests are read first, outside the transaction.
    const prs = body.status === "done" ? await checkPrsBeforeDone(db, taskPrs, c.var.actor, c.req.param("ref"), body.result) : undefined;
    const { change, notWoken } = await db
      .transaction(async (tx) => {
        const made = await updateTask(tx, c.var.actor, c.req.param("ref"), body, { prs, wakeDepthLimit });
        return { change: made, notWoken: await notWokenBy(tx, made.wakingEventIds ?? []) };
      })
      .catch(async (error: unknown) => {
        // A `done` refused for a person's answer that nothing takes up is recorded in the workroom all the same.
        if (error instanceof AnswerNotTakenUpError) {
          const recorded = await db.transaction((tx) => recordRefusal(tx, c.var.actor, error));
          onMessageSent?.(toMessageDto({ ...recorded, senderHandle: c.var.actor.handle }), WAKES_UNCHANGED);
        }
        throw error;
      });
    onTaskChanged?.(change);
    // What the Task reported where it came from is a message like any other.
    if (change.projection !== undefined) onMessageSent?.(change.projection, WAKES_UNCHANGED);
    const response: TaskResponse = {
      task: withTaskRelease(change.task, liveReleases()),
      ...notWoken,
      ...(change.replacedAsk === undefined ? {} : { replaced_seq: change.replacedAsk }),
    };
    return c.json(response);
  });

  app.post("/api/tasks/:ref/reopen", async (c) => {
    const { note } = valid(parseWith(reopenTaskBodySchema, await jsonBody(c.req)));
    const { change, notWoken } = await db.transaction(async (tx) => {
      const made = await updateTask(tx, c.var.actor, c.req.param("ref"), { status: "todo" }, { reopening: note });
      return { change: made, notWoken: await notWokenBy(tx, [...(made.wakingEventIds ?? []), made.said?.id]) };
    });
    onTaskChanged?.(change);
    if (change.said !== undefined) onMessageSent?.(change.said, WAKES_UNCHANGED);
    const response: TaskResponse = { task: withTaskRelease(change.task, liveReleases()), ...notWoken };
    return c.json(response);
  });

  for (const [path, decision] of [["approve", "approved"], ["decline", "declined"]] as const) {
    app.post(`/api/tasks/:ref/${path}`, async (c) => {
      const body = valid(parseWith(taskDecisionBodySchema, await jsonBody(c.req)));
      const decide = () =>
        db.transaction((tx) => decideTask(tx, c.var.actor, c.req.param("ref"), decision, body, { pausesRunners: runnerPauses !== undefined, now: now() }));
      // A runner's pause changes in the orchestrator's queue, in the decision's transaction (tasks/waitingAction.ts).
      const changesPause = decision === "approved" && runnerPauses !== undefined && (await asksToChangePause(db, body.waiting_event_id));
      const change = changesPause
        ? await runnerPauses.changePauseInOrder(async () => {
            const decided = await decide();
            return { value: decided, pause: decided.carriedOut?.done === true ? decided.carriedOut.pause : undefined };
          })
        : await decide();
      for (const run of change.carriedOut?.done === true ? change.carriedOut.endedRuns : []) onRunEnded?.(run);
      if (change.carriedOut?.done === true && change.carriedOut.actorsChanged === true) onActorsChanged?.();
      onTaskChanged?.(change);
      const response: TaskResponse = { task: withTaskRelease(change.task, liveReleases()) };
      return c.json(response);
    });
  }

  app.post("/api/tasks/:ref/answer", async (c) => {
    const body = valid(parseWith(taskAnswerBodySchema, await jsonBody(c.req)));
    const seen = parseSeenCursor(c.req.header(SEEN_UP_TO_SEQ_HEADER), c.req.header(SEEN_MESSAGE_IDS_HEADER));
    const { change, notWoken } = await db.transaction(async (tx) => {
      const made = await answerTask(tx, c.var.actor, c.req.param("ref"), body, seen);
      return { change: made, notWoken: await notWokenBy(tx, made.wakingEventIds ?? []) };
    });
    onTaskChanged?.(change);
    const response: TaskResponse = { task: withTaskRelease(change.task, liveReleases()), ...notWoken };
    return c.json(response);
  });

  app.put("/api/tasks/:ref/workspaces", async (c) => {
    const body = valid(parseWith(recordTaskWorkspaceBodySchema, await jsonBody(c.req)));
    const task = await db.transaction((tx) => recordWorkspace(tx, c.var.actor, c.req.param("ref"), body));
    onTaskChanged?.({ task, unblockedWorkroomIds: [] });
    const response: TaskResponse = { task: withTaskRelease(task, liveReleases()) };
    return c.json(response);
  });
}
