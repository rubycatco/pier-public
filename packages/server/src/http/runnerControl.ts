/**
 * What a runner's own daemon asks of the server by its runner token, outside any Run: what the server knows of
 * the runner (its version, its pause, its live Runs), and pausing it while it changes version (`pier daemon
 * upgrade`, runs/runnerPause.ts). An owner sees and lifts the same pauses on the Computers page (`/api/runners/:id/pause`).
 * And the pictures given to a model called with `pier exec` that is at work there, and those it made.
 *
 * These routes come before the `/api/*` sign-in, which knows actors and not runners.
 */

import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";

import type { Context, Env, Hono } from "hono";

import { parseWith, runnerPauseBodySchema } from "@pier/shared/core";
import { RUN_ID_HEADER, type ApiErrorCode, type ApiErrorResponse, type RunnerPauseDto, type RunnerPauseResponse, type RunnerResumeResponse } from "@pier/shared/protocol";

import { describeRunner, type RunnerLiveness } from "../admin.ts";
import type { StoredFile } from "../attachments/store.ts";
import { authenticateRunner } from "../auth/tokens.ts";
import type { DbPool } from "../db/client.ts";
import { InvalidRequestError, RunnerNotFoundError, RunnerUnavailableError } from "../errors.ts";
import type { MadePictureUpload } from "../execs/madePictures.ts";
import type { Orchestrator } from "../runs/orchestrator.ts";
import type { LiftOutcome, PauseOutcome } from "../runs/runnerPause.ts";
import { noteCaller, noteErrorCode } from "../slowOperations.ts";

/** The orchestrator's part in pausing: it applies a pause between the frames it sends. */
export type RunnerPauses = Pick<Orchestrator, "pauseRunner" | "resumeRunner" | "changePauseInOrder" | "changeRuntimeInOrder" | "acceptsWork" | "defaultIdleStopMinutes" | "drainOf" | "knowsClaudeAccounts">;

export interface RunnerControlOptions {
  readonly db: DbPool;
  readonly liveness: RunnerLiveness;
  readonly pauses: RunnerPauses | undefined;
  readonly readJson: (c: Context) => Promise<unknown>;
  /** A picture given to a model that is at work on that runner now (execs/service.ts `pictureFor`); undefined for any other. */
  readonly execPicture: (runnerId: string, panelRunId: string, pictureId: string) => Promise<(StoredFile & { readonly mime: string }) | undefined>;
  /** Keeps a picture that a model at work on that runner made (execs/madePictures.ts); false when there is no such model. */
  readonly keepMadePicture: (upload: MadePictureUpload) => Promise<boolean>;
}

const errorBody = (code: ApiErrorCode, message: string): ApiErrorResponse => {
  noteErrorCode(code);
  return { error: { code, message } };
};

/** The answer to a pause request, or the error it came to. */
export function pauseAnswer(c: Context, outcome: PauseOutcome): Response {
  if (outcome.kind === "no_runner") throw new RunnerNotFoundError("No such computer.");
  if (outcome.kind === "paused_by_another") return pausedByAnother(c, outcome.pause);
  const body: RunnerPauseResponse = { pause: outcome.pause };
  return c.json(body);
}

/** The answer to a request to lift a pause, or the error it came to. */
export function resumeAnswer(c: Context, outcome: LiftOutcome): Response {
  if (outcome.kind === "no_runner") throw new RunnerNotFoundError("No such computer.");
  if (outcome.kind === "paused_by_another") return pausedByAnother(c, outcome.pause);
  const body: RunnerResumeResponse = { lifted: outcome.kind === "lifted" };
  return c.json(body);
}

function pausedByAnother(c: Context, pause: RunnerPauseDto): Response {
  const who = pause.by === "owner" ? "an owner" : "another upgrade";
  return c.json({ ...errorBody("RUNNER_PAUSED", `This computer is paused by ${who} since ${pause.since}: ${pause.reason || "no reason given"}.`), pause }, 409);
}

export function serveRunnerControl<E extends Env>(app: Hono<E>, { db, liveness, pauses, readJson, execPicture, keepMadePicture }: RunnerControlOptions): void {
  const runnerOf = async (c: Context): Promise<string | Response> => {
    // A Run's loopback proxy sends the runner token on the Run's behalf and names the Run: these routes are the
    // daemon's alone, so a Run could otherwise pause its machine or interrupt its siblings' turns.
    if (c.req.header(RUN_ID_HEADER) !== undefined) {
      return c.json(errorBody("UNAUTHENTICATED", "Only this computer's daemon may use its runner routes, not a Run."), 401);
    }
    const runnerId = await authenticateRunner(db, c.req.header("authorization"));
    if (runnerId !== undefined) {
      noteCaller("runner");
      return runnerId;
    }
    c.header("WWW-Authenticate", "Bearer");
    return c.json(errorBody("UNAUTHENTICATED", "Send this computer's runner token as `Authorization: Bearer <token>`."), 401);
  };
  const needPauses = (): RunnerPauses => {
    if (pauses === undefined) throw new RunnerUnavailableError("This server pauses no computers.");
    return pauses;
  };

  app.get("/api/runner", async (c) => {
    const runnerId = await runnerOf(c);
    if (typeof runnerId !== "string") return runnerId;
    return c.json(await describeRunner(db, runnerId, liveness));
  });

  app.post("/api/runner/pause", async (c) => {
    const runnerId = await runnerOf(c);
    if (typeof runnerId !== "string") return runnerId;
    const body = parseWith(runnerPauseBodySchema, await readJson(c));
    if (!body.ok) throw new InvalidRequestError(body.message);
    if (body.value.id === undefined) throw new InvalidRequestError("Name the pause with `id`, so that the same request can lift it.");
    return pauseAnswer(c, await needPauses().pauseRunner(runnerId, { id: body.value.id, by: "upgrade", reason: body.value.reason ?? "" }));
  });

  app.delete("/api/runner/pause/:id", async (c) => {
    const runnerId = await runnerOf(c);
    if (typeof runnerId !== "string") return runnerId;
    return resumeAnswer(c, await needPauses().resumeRunner(runnerId, { id: c.req.param("id"), by: "upgrade" }));
  });

  // The one way a runner reads what people wrote without a Run: a picture a called model was given, while it is at work here.
  app.get("/api/runner/execs/:run/pictures/:picture", async (c) => {
    const runnerId = await runnerOf(c);
    if (typeof runnerId !== "string") return runnerId;
    const picture = await execPicture(runnerId, c.req.param("run"), c.req.param("picture"));
    if (picture === undefined) return c.json(errorBody("NOT_FOUND", "No model at work on this computer was given that picture."), 404);
    return new Response(Readable.toWeb(picture.body) as ReadableStream, {
      headers: { "content-type": picture.mime, "content-length": String(picture.size), "x-content-type-options": "nosniff", "cache-control": "no-store" },
    });
  });

  // And the one way it adds to what people read without a Run: a picture that model made, before its report ends the call.
  app.put("/api/runner/execs/:run/made/:place", async (c) => {
    const runnerId = await runnerOf(c);
    if (typeof runnerId !== "string") return runnerId;
    const kept = await keepMadePicture({ runnerId, panelRunId: c.req.param("run"), place: Number(c.req.param("place")), name: c.req.query("name"), body: c.req.raw.body });
    if (!kept) return c.json(errorBody("NOT_FOUND", "No model at work on this computer has a picture to hand over there."), 404);
    return c.body(null, 204);
  });
}
