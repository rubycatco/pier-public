/**
 * What the daemon and the process of a called model tell each other (T-2544): files in the call's `host/` directory, which
 * the model cannot reach. The process runs on its own, like a Run's (runs/host/), so that a daemon that stops, is upgraded or
 * dies leaves it working. A call has one question and one answer, so files do: the next daemon finds them where they are.
 * That one may be of another version: what is added here is optional.
 */

import { randomUUID } from "node:crypto";
import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { ClaudeAccountRef, ExecStartFrame, MissingPictureDto, PanelAnswerOutcome } from "@pier/shared/protocol";

import type { ModelUsage, RunUsage, RuntimeKind } from "../runtime/runtimeSession.ts";
import type { ExecPlace } from "./execPlace.ts";
import type { TakenPicture } from "./madePictures.ts";

/** `job.json`: what the process does. */
export interface ExecJob {
  /** The panel run's id, which its processes carry as `PIER_RUN_ID`. */
  readonly id: string;
  /** Which daemon's pairing it works for (`runnerDigest`): a daemon paired anew sends none of it. */
  readonly runner: string;
  readonly pierHome: string;
  readonly runtime: RuntimeKind;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly account?: ClaudeAccountRef | undefined;
  readonly prompt: string;
  readonly code?: ExecStartFrame["code"];
  /** When it hands over what it has, in epoch milliseconds. */
  readonly deadlineAt: number;
}

/** `answer.json`: the last thing it writes. */
export interface ExecAnswer {
  readonly outcome: PanelAnswerOutcome;
  /** The report, or as much as was written of it. */
  readonly output?: string | undefined;
  readonly failure?: string | undefined;
  readonly reason?: string | undefined;
  readonly resetsAt?: string | undefined;
  readonly limitType?: string | undefined;
  readonly model?: string | undefined;
  readonly usage: RunUsage | null;
  readonly usageByModel: readonly ModelUsage[];
  readonly endedAt: string;
  /** The pictures that were taken into `host/`, and what of them was not (madePictures.ts). */
  readonly made?: readonly TakenPicture[] | undefined;
  readonly left?: readonly MissingPictureDto[] | undefined;
}

/** `activity.json`: what it is doing. */
export interface ExecActivity {
  readonly summary: string | null;
  /** Epoch milliseconds. */
  readonly at: number;
}

export interface HostFiles {
  readonly job: ExecJob;
  readonly activity: ExecActivity;
  /** The daemon asks it to hand over what it has. */
  readonly stop: Record<string, never>;
  readonly answer: ExecAnswer;
}

const fileOf = (place: ExecPlace, name: keyof HostFiles): string => join(place.host, `${name}.json`);

/** Whole or not at all: the other side may read at any moment. */
export async function writeHostFile<Name extends keyof HostFiles>(place: ExecPlace, name: Name, content: HostFiles[Name]): Promise<void> {
  const partial = `${fileOf(place, name)}.${randomUUID()}`;
  await writeFile(partial, JSON.stringify(content), { mode: 0o600 });
  await rename(partial, fileOf(place, name));
}

/** Whether a file has what its reader goes by. An answer is weighed as the frame it is sent as (execRunner.ts). */
const WELL_FORMED: { readonly [Name in keyof HostFiles]?: (content: { readonly [Field in keyof HostFiles[Name]]?: unknown }) => boolean } = {
  job: ({ runner, deadlineAt }) => typeof runner === "string" && typeof deadlineAt === "number",
  activity: ({ summary, at }) => (summary === null || typeof summary === "string") && typeof at === "number" && !Number.isNaN(new Date(at).getTime()),
};

/** Undefined when there is none. Fails when there is one that cannot be read, such as while the daemon has too many files open, or that is not what it should be. */
export async function readHostFile<Name extends keyof HostFiles>(place: ExecPlace, name: Name): Promise<HostFiles[Name] | undefined> {
  const text = await readFile(fileOf(place, name), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (text === undefined) return undefined;
  const content = JSON.parse(text) as HostFiles[Name] | null;
  if (content === null || WELL_FORMED[name]?.(content) === false) throw new Error(`${fileOf(place, name)} is not what it should be.`);
  return content;
}

export const noSpending = (): Pick<ExecAnswer, "usage" | "usageByModel" | "endedAt"> => ({ usage: null, usageByModel: [], endedAt: new Date().toISOString() });
