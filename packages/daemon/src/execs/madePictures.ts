/**
 * The pictures an executor hands over (T-2660). Once the model is done, its process takes what it left in `pictures/` of its
 * directory, one time, into the call's `host/`, which the model cannot reach, and names them in its answer (execProcess.ts).
 * From there the daemon sends them to the server before the report, which then has them (execRunner.ts). So however often they
 * are sent, they are the same.
 *
 * Neither reads the model's directory itself: they may read all the owner's files, and the model may put a link in the place
 * of a picture or of a directory above it, also while they look. Node does, inside the very sandbox the model has
 * (`writeReader`), and gives out nothing that the model could not have read and written into its report. The command for it is
 * written before the model begins, while the paths it opens are still Pier's.
 */

import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { EXEC_LIMITS, madePictureMime, type MissingPictureDto } from "@pier/shared/protocol";

import { execSandboxedCommand } from "../runtime/execSandbox.ts";
import type { RuntimeKind } from "../runtime/runtimeSession.ts";
import { ownOf, type ExecPlace } from "./execPlace.ts";

const MEGABYTES = `${String(EXEC_LIMITS.pictureBytes / 1024 / 1024)} MB`;
const RETRY_MS = 2_000;
/** Refusals of the moment: something else was changing its run (`TryAgainError` of the server), or too much was asked at once. */
const AGAIN: ReadonlySet<number> = new Set([409, 429]);
const PICTURE_NAME = /\.(?:png|jpe?g|webp)$/i;
/** Of how many the report says why they are missing. */
const TOLD = 2 * EXEC_LIMITS.madePictures;
const NO_TIME = "there was no time left";

/** What it is told of this, in what it knows of where it works. */
export const ABOUT_PICTURES = `A picture you make for whoever called you goes in \`pictures/\` in your directory: a .png, .jpg or .webp file, at most ${String(EXEC_LIMITS.madePictures)} of them, of ${MEGABYTES} each. They are handed over with your report once you are done. Name them there and say what each shows. No other file is handed over.`;

/** Writes the command that runs Node in the sandbox a model of `kind` has there, and returns its path. Before the model begins: it could lead the paths elsewhere. */
export const writeReader = (kind: RuntimeKind, place: ExecPlace, pierHome: string): Promise<string> =>
  execSandboxedCommand(kind, { own: ownOf(place), read: [], pierHome, host: join(place.host, "reader") }, process.execPath);

const LIST = `process.stdout.write(JSON.stringify(require("node:fs").readdirSync(process.argv[1])));`;
/** One byte more than may be taken tells that it is too large. Never waits for a pipe to be written to. */
const READ = `
const fs = require("node:fs");
const [path, most] = process.argv.slice(1);
const file = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
const bytes = Buffer.alloc(Number(most) + 1);
let size = 0;
for (let read = -1; read !== 0 && size < bytes.length; size += read) read = fs.readSync(file, bytes, size, bytes.length - size, null);
process.stdout.write(bytes.subarray(0, size));
`;

export interface TakenPicture {
  readonly name: string;
  readonly mime: string;
}

/** What its answer says of them. The first is `madeFile(place, 1)`, and so on. */
export interface TakenPictures {
  readonly made?: readonly TakenPicture[];
  readonly left?: readonly MissingPictureDto[];
}

const madeFile = (place: ExecPlace, at: number): string => join(place.host, `made-${String(at)}`);

/** Where they are looked for, by what, and what ends it. */
export interface Taking {
  readonly place: ExecPlace;
  /** The command `writeReader` wrote; none when it could not. */
  readonly reader: string | undefined;
  readonly signal: AbortSignal;
}

/** What `script` writes, run by the reader. */
const inside = ({ place, reader, signal }: Taking, script: string, args: readonly string[]): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    if (reader === undefined) throw new Error("There is nothing to read them with.");
    const env = { HOME: place.home, TMPDIR: place.tmp, PATH: process.env.PATH };
    execFile(reader, ["-e", script, ...args], { cwd: place.work, env, encoding: "buffer", maxBuffer: EXEC_LIMITS.pictureBytes + 1024, signal, killSignal: "SIGKILL" }, (error, said) =>
      error === null ? resolve(said) : reject(error),
    );
  });

async function namesLeft(taking: Taking): Promise<string[]> {
  const names = JSON.parse((await inside(taking, LIST, [taking.place.pictures])).toString()) as string[];
  return names.filter((name) => !name.startsWith(".")).toSorted();
}

/** Whether one that was not done left any: they stay where they are, and the report says so. */
export async function leavePictures(taking: Taking): Promise<TakenPictures> {
  const names = await namesLeft(taking).catch(() => []);
  return names.length === 0 ? {} : { left: [{ why: "it was not done" }] };
}

/** Takes those of one that is done. It never fails, and is over as soon as its signal says. */
export async function takePictures(taking: Taking): Promise<TakenPictures> {
  const { place, signal } = taking;
  let names: readonly string[];
  try {
    names = await namesLeft(taking);
  } catch (error) {
    console.error("Looking for the pictures an executor made failed:", error);
    return { left: [{ why: signal.aborted ? NO_TIME : "it could not be read" }] };
  }
  const pictures = names.filter((name) => PICTURE_NAME.test(name));
  const taken = pictures.slice(0, EXEC_LIMITS.madePictures);
  const read = await Promise.all(taken.map((name) => inside(taking, READ, [join(place.pictures, name), String(EXEC_LIMITS.pictureBytes)]).catch(() => undefined)));
  const made: TakenPicture[] = [];
  const left: MissingPictureDto[] = [];
  for (const name of names) {
    const at = taken.indexOf(name);
    const bytes = read[at];
    const mime = bytes === undefined ? undefined : madePictureMime(bytes);
    const why =
      at === -1
        ? pictures.includes(name) ? `only ${String(EXEC_LIMITS.madePictures)} are taken` : "its name does not end in .png, .jpg or .webp"
        : bytes === undefined
          ? signal.aborted ? NO_TIME : "it cannot be read"
          : bytes.length > EXEC_LIMITS.pictureBytes ? `it is larger than ${MEGABYTES}` : mime === undefined ? "it is no PNG, JPEG or WebP picture" : undefined;
    // oxlint-disable-next-line no-await-in-loop -- at most four.
    const kept = why === undefined && (await writeFile(madeFile(place, made.length + 1), bytes!, { mode: 0o600 }).then(() => true, () => false));
    if (kept) made.push({ name, mime: mime! });
    else left.push({ name, why: why ?? "it could not be kept" });
  }
  if (left.length > TOLD) left.splice(TOLD, left.length, { name: `${String(left.length - TOLD)} more`, why: "they are not named here" });
  return { ...(made.length === 0 ? {} : { made }), ...(left.length === 0 ? {} : { left }) };
}

export interface SendOptions {
  readonly serverUrl: string;
  readonly runnerToken: string;
  /** Ends it, whatever it is at. */
  readonly signal: AbortSignal;
  readonly retryMs?: number | undefined;
}

/** Sends one to its place, from 1. While the server is away, as during an upgrade, or busy with its run, it is tried again. Says why it was refused, or "unknown" when it was ended before there was an answer. */
async function send(id: string, at: number, { name, mime }: TakenPicture, bytes: Buffer, { serverUrl, runnerToken, signal, retryMs = RETRY_MS }: SendOptions): Promise<string | undefined> {
  const url = new URL(`/api/runner/execs/${id}/made/${String(at)}`, serverUrl);
  url.searchParams.set("name", name);
  while (!signal.aborted) {
    // oxlint-disable-next-line no-await-in-loop -- one try after the other.
    const status = await fetch(url, { method: "PUT", headers: { authorization: `Bearer ${runnerToken}`, "content-type": mime }, body: new Uint8Array(bytes), signal }).then(
      async (answer) => (await answer.body?.cancel(), answer.ok ? undefined : answer.status),
      () => 0,
    );
    if (status === undefined) return undefined;
    if (status >= 400 && status < 500 && !AGAIN.has(status)) return `the server answered ${String(status)}`;
    // oxlint-disable-next-line no-await-in-loop
    await sleep(retryMs, undefined, { signal }).catch(() => undefined);
  }
  return "unknown";
}

/**
 * Sends those that were taken, each to its place among them. Returns those that the server refused, and with their place those of
 * which it is not known whether they arrived: the server knows. It never fails, and is over as soon as `signal` says.
 */
export async function sendPictures(id: string, place: ExecPlace, made: readonly TakenPicture[], to: SendOptions): Promise<readonly MissingPictureDto[]> {
  const missing = new Map<number, MissingPictureDto>(made.map(({ name }, index) => [index + 1, { name, why: NO_TIME, place: index + 1 }]));
  const work = async (): Promise<void> => {
    for (const [index, picture] of made.entries()) {
      const at = index + 1;
      // oxlint-disable-next-line no-await-in-loop -- one after the other: at most four, and the first counts most.
      const bytes = await readFile(madeFile(place, at)).catch(() => undefined);
      // oxlint-disable-next-line no-await-in-loop
      const why = bytes === undefined ? "it could not be read" : await send(id, at, picture, bytes, to);
      if (why === undefined) missing.delete(at);
      else if (why !== "unknown") missing.set(at, { name: picture.name, why });
    }
  };
  const over = new Promise<void>((resolve) => {
    if (to.signal.aborted) resolve();
    else to.signal.addEventListener("abort", () => resolve(), { once: true });
  });
  if (made.length > 0 && !to.signal.aborted) await Promise.race([over, work()]);
  return [...missing.values()];
}
