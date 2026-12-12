/**
 * What each runtime on the machine offers (`runner:models`), and when the daemon asks again: on each connection,
 * and every `RUNTIME_MODELS_INTERVAL_MS` while connected, so that a new model, a login or an upgraded runtime shows
 * without restarting the daemon.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { RUNTIME_CATALOG_LIMITS, type RunnerModelsFrame, type RuntimeCatalogDto } from "@pier/shared/protocol";

import { RUNTIME_KINDS, type RuntimeDriver, type RuntimeKind } from "./runtime/runtimeSession.ts";

/** Half an hour: a model a runtime starts to offer shows in Pier by then, and asking is cheap (codex: ~0.4 s). */
export const RUNTIME_MODELS_INTERVAL_MS = 30 * 60_000;

/** How long one runtime may take to list its models before it is reported as unable to. */
const LIST_MODELS_TIMEOUT_MS = 60_000;

/**
 * Efforts a runtime lists that Pier does not offer. Codex's `persistent` (GPT-6.3 Astra's Persistent mode) keeps
 * one turn working for up to 24 hours, where a Pier Run is woken turn by turn and stopped when its work ends:
 * offered as a plain effort, choosing it would start that mode unplanned.
 */
const UNRUN_EFFORTS: ReadonlySet<string> = new Set(["persistent"]);

export interface RuntimeModelsReporter {
  /** The server welcomed a new connection: it is sent its own list, asked for it. */
  welcomed(): void;
  close(): void;
}

/**
 * One listing at a time; a list is sent only when it differs from the last one this connection was sent. A
 * listing started for an earlier connection is not sent on a later one: that connection is listed for itself.
 */
export function reportRuntimeModels(options: {
  readonly list: () => Promise<RunnerModelsFrame>;
  readonly connected: () => boolean;
  readonly send: (frame: RunnerModelsFrame) => void;
  readonly everyMs: number;
}): RuntimeModelsReporter {
  let welcomes = 0;
  let listing = false;
  let listAgain = false;
  let sent: string | undefined;

  function report(): void {
    if (!options.connected() || welcomes === 0) return;
    if (listing) {
      listAgain = true;
      return;
    }
    listing = true;
    const forWelcome = welcomes;
    options
      .list()
      .then((frame) => {
        const text = JSON.stringify(frame);
        if (forWelcome !== welcomes || !options.connected() || text === sent) return;
        options.send(frame);
        sent = text;
      })
      .catch((error: unknown) => console.error("Listing the runtimes' models failed:", error))
      .finally(() => {
        listing = false;
        if (forWelcome !== welcomes || listAgain) {
          listAgain = false;
          report();
        }
      });
  }
  const timer = setInterval(report, options.everyMs);
  timer.unref();

  return {
    welcomed() {
      welcomes += 1;
      sent = undefined;
      report();
    },
    close() {
      clearInterval(timer);
    },
  };
}

export async function listRuntimeModels(loadDriver: (kind: RuntimeKind) => Promise<RuntimeDriver>, cwd: string): Promise<RunnerModelsFrame> {
  const listed = await Promise.all(
    RUNTIME_KINDS.map(async (kind): Promise<[RuntimeKind, RuntimeCatalogDto]> => {
      try {
        const driver = await loadDriver(kind);
        if (driver.listModels === undefined) return [kind, { status: "unavailable", reason: "It cannot list its models." }];
        const timeout = sleep(LIST_MODELS_TIMEOUT_MS, { status: "unavailable", reason: "It took too long to list its models." } as const, { ref: false });
        return [kind, fitted(await Promise.race([driver.listModels(cwd), timeout]))];
      } catch (error) {
        return [kind, fitted({ status: "unavailable", reason: error instanceof Error ? error.message : String(error) })];
      }
    }),
  );
  return { type: "runner:models", runtimes: Object.fromEntries(listed) };
}

/**
 * The runtime's list as the server takes it: all runtimes share one frame, so one runtime's long error or odd
 * entry must not get the others' refused. What cannot be shortened, such as an over-long model id, is left out,
 * and so are efforts Pier does not run (`UNRUN_EFFORTS`).
 */
export function fitted(catalog: RuntimeCatalogDto): RuntimeCatalogDto {
  const limits = RUNTIME_CATALOG_LIMITS;
  if (catalog.status === "unavailable") return { status: "unavailable", reason: catalog.reason.slice(0, limits.reason) };
  const fits = (text: string): boolean => text.length > 0 && text.length <= limits.effort && !UNRUN_EFFORTS.has(text);
  return {
    status: "ok",
    models: catalog.models
      .filter((model) => model.id.length > 0 && model.id.length <= limits.id)
      .slice(0, limits.models)
      .map((model) => {
        const levels = model.effort_levels?.filter(fits).slice(0, limits.effortLevels);
        return {
          id: model.id,
          ...(model.display_name === undefined ? {} : { display_name: model.display_name.slice(0, limits.id) }),
          ...(levels === undefined ? {} : { effort_levels: levels }),
          ...(model.default_effort !== undefined && fits(model.default_effort) ? { default_effort: model.default_effort } : {}),
          ...(model.default === true ? { default: true } : {}),
        };
      }),
    ...(catalog.side_question === true ? { side_question: true } : {}),
  };
}
