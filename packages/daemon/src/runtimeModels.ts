/**
 * What each runtime on the machine offers (`runner:models`), and when the daemon asks again: on each connection,
 * and every `RUNTIME_MODELS_INTERVAL_MS` while connected, so that a new model, a login or an upgraded runtime shows
 * without restarting the daemon.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { RUNTIME_CATALOG_LIMITS, type ClaudeAccountsReport, type RunnerModelsFrame, type RuntimeCatalogDto } from "@pier/shared/protocol";

import { RUNTIME_KINDS, type RuntimeDriver, type RuntimeKind } from "./runtime/runtimeSession.ts";

/** Half an hour: a model a runtime starts to offer shows in Pier by then, and asking is cheap (codex: ~0.4 s). */
export const RUNTIME_MODELS_INTERVAL_MS = 30 * 60_000;

/** How long one runtime may take to list its models before it is reported as unable to. */
export const LIST_MODELS_TIMEOUT_MS = 60_000;

/**
 * Efforts a runtime lists that Pier does not offer. Codex's `persistent` (GPT-6.3 Astra's Persistent mode) keeps
 * one turn working for up to 24 hours, where a Pier Run is woken turn by turn and stopped when its work ends:
 * offered as a plain effort, choosing it would start that mode unplanned.
 */
const UNRUN_EFFORTS: ReadonlySet<string> = new Set(["persistent"]);

/**
 * An effort a runtime lists by the name `default`, such as MiniMax Code's for M3.1-Flash: Pier's own Default, which
 * leaves the effort to the runtime, stands for it, so the form does not offer a second Default. Unlike choosing
 * `default`, leaving the effort out does not reset a resumed session that ran at another effort: it keeps that one
 * until the agent's next new session.
 */
const RUNTIME_DEFAULT_EFFORT = "default";

export interface RuntimeModelsReporter {
  /** The server welcomed a new connection: it is sent its own list, asked for it. */
  welcomed(): void;
  /** Something changed what the runtimes offer, such as a sign-in: asks now rather than at the next turn of the clock. */
  again(): void;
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
    again: report,
    close() {
      clearInterval(timer);
    },
  };
}

/**
 * Lists what each runtime offers, the next time as well: when asking a runtime fails in a way that may pass (it
 * threw, or took longer than `timeoutMs`), the frame keeps that runtime's last `ok` list, so that one slow listing
 * on a busy machine does not take its models and side questions away until the next one. A runtime that says it is
 * not installed, not logged in or cannot list replaces its list; one that has never listed is `unavailable`.
 */
export function runtimeModelsLister(
  loadDriver: (kind: RuntimeKind) => Promise<RuntimeDriver>,
  cwd: string,
  timeoutMs = LIST_MODELS_TIMEOUT_MS,
  accounts?: (ownList: Promise<RuntimeCatalogDto>) => Promise<ClaudeAccountsReport>,
): () => Promise<RunnerModelsFrame> {
  const lastOk = new Map<RuntimeKind, RuntimeCatalogDto>();

  async function listOne(kind: RuntimeKind): Promise<RuntimeCatalogDto> {
    let catalog: RuntimeCatalogDto | undefined;
    let failure: string;
    try {
      const driver = await loadDriver(kind);
      if (driver.listModels === undefined) return { status: "unavailable", reason: "It cannot list its models." };
      catalog = await Promise.race([driver.listModels(cwd), sleep(timeoutMs, undefined, { ref: false })]);
      failure = "It took too long to list its models.";
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
    if (catalog !== undefined) {
      const listed = fitted(catalog);
      if (listed.status === "ok") lastOk.set(kind, listed);
      else lastOk.delete(kind);
      return listed;
    }
    const kept = lastOk.get(kind);
    if (kept !== undefined) console.error(`Listing ${kind}'s models failed, so its last list is kept: ${failure}`);
    return kept ?? fitted({ status: "unavailable", reason: failure });
  }

  return async () => {
    const lists = Object.fromEntries(RUNTIME_KINDS.map((kind) => [kind, listOne(kind)])) as Record<RuntimeKind, Promise<RuntimeCatalogDto>>;
    // Claude's list is that of the computer's own sign-in, and may say that nobody is signed in to it.
    const [listed, claudeAccounts] = await Promise.all([Promise.all(RUNTIME_KINDS.map(async (kind) => [kind, await lists[kind]] as const)), accounts?.(lists.claude)]);
    return { type: "runner:models", runtimes: Object.fromEntries(listed), ...(claudeAccounts === undefined ? {} : { claude_accounts: claudeAccounts }) };
  };
}

/**
 * The runtime's list as the server takes it: all runtimes share one frame, so one runtime's long error or odd
 * entry must not get the others' refused. What cannot be shortened, such as an over-long model id, is left out,
 * and so are efforts Pier does not run (`UNRUN_EFFORTS`) or offers as its own Default (`RUNTIME_DEFAULT_EFFORT`).
 */
export function fitted(catalog: RuntimeCatalogDto): RuntimeCatalogDto {
  const limits = RUNTIME_CATALOG_LIMITS;
  if (catalog.status === "unavailable") {
    return { status: "unavailable", reason: catalog.reason.slice(0, limits.reason), ...(catalog.signed_out === true ? { signed_out: true } : {}) };
  }
  const fits = (text: string): boolean =>
    text.length > 0 && text.length <= limits.effort && !UNRUN_EFFORTS.has(text) && text !== RUNTIME_DEFAULT_EFFORT;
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
    ...(catalog.isolated_panel === undefined ? {} : { isolated_panel: catalog.isolated_panel }),
    ...(catalog.isolated_panel_reason === undefined
      ? {}
      : { isolated_panel_reason: catalog.isolated_panel_reason.slice(0, limits.reason) }),
  };
}
