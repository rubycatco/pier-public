import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import {
  ISOLATED_PANEL_RUNTIMES,
  PANEL_LIMITS,
  type ChannelAdvisorDto,
  type IsolatedPanelRuntime,
} from "@pier/shared/protocol";

import { advisorEfforts, changeAdvisors, type AdvisorChange } from "../channels/channelAdvisors.ts";
import { isolatedCatalogs, panelModelChoices } from "../panels/isolatedModels.ts";
import { panelRuntimeName } from "../panels/livePanels.ts";
import {
  ALERT, CHIP, DANGER_BUTTON, Disclosure, FIELD, FIELD_HELP, FIELD_LABEL, INLINE_QUIET_BUTTON,
  OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, RuntimeIcon, TONE,
} from "./bits.tsx";
import { ModalDialog, Select } from "./kit.tsx";
import { ModelPickers } from "./ModelPickers.tsx";
import { messageOf, useRunners, useSession } from "./session.ts";

interface Editor {
  readonly before: readonly ChannelAdvisorDto[];
  readonly advisor?: ChannelAdvisorDto;
}

export function ChannelAdvisors({ channelId, advisors }: {
  readonly channelId: string;
  readonly advisors: readonly ChannelAdvisorDto[];
}) {
  const { api, me } = useSession();
  const queries = useQueryClient();
  const owner = me.kind === "human" && me.role === "owner";
  const [editor, setEditor] = useState<Editor>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const full = advisors.length >= PANEL_LIMITS.maxAdvisors;

  function open(next?: Editor) {
    setError(undefined);
    setEditor(next);
  }

  async function save(change: AdvisorChange) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await changeAdvisors(api, channelId, editor?.before ?? advisors, change);
      setEditor(undefined);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      await queries.invalidateQueries({ queryKey: ["channels"] });
      setBusy(false);
    }
  }

  return (
    <Disclosure label="Advisors" detail={advisors.length}>
      <p className={FIELD_HELP}>
        {advisors.length === 0
          ? <>Once the owner adds an advisor, agents here can ask it for a second opinion with <code>pier consult</code>.</>
          : <>Agents here use <code>pier consult</code> to ask the default advisor, a named advisor or all of them.</>}
      </p>
      {advisors.length > 0 && (
        <ol className="mt-2 space-y-2">
          {advisors.map((advisor, index) => (
            <li key={advisor.id} className="flex items-start gap-2">
              <RuntimeIcon runtime={advisor.runtime} className="mt-1 size-4" />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="text-sm font-medium wrap-anywhere">{advisor.name}</span>
                  {index === 0 ? (
                    <span className={`${CHIP} ${TONE.neutral}`}>Default</span>
                  ) : owner && (
                    <button type="button" className={INLINE_QUIET_BUTTON} disabled={busy}
                      aria-label={`Make ${advisor.name} the default`} onClick={() => void save({ makeDefault: advisor.id })}>
                      Make default
                    </button>
                  )}
                </div>
                <p className="text-xs leading-5 wrap-anywhere text-ink-600 dark:text-ink-300">
                  {panelRuntimeName(advisor.runtime)} · {advisor.model ?? "Computer default"} · {advisor.effort ?? "Default"} effort
                </p>
              </div>
              {owner && (
                <button type="button" className={QUIET_BUTTON} disabled={busy}
                  aria-label={`Edit ${advisor.name}`} onClick={() => open({ before: advisors, advisor })}>
                  Edit
                </button>
              )}
            </li>
          ))}
        </ol>
      )}
      {owner && !full && (
        <button type="button" className={`${OUTLINE_BUTTON} mt-2`} disabled={busy} onClick={() => open({ before: advisors })}>
          Add advisor
        </button>
      )}
      {owner && full && <p className={FIELD_HELP}>Remove an advisor to add another. The limit is {PANEL_LIMITS.maxAdvisors}.</p>}
      {editor === undefined && error && <p role="alert" className={`${ALERT} mt-1`}>{error}</p>}
      {owner && editor !== undefined && (
        <AdvisorEditor editor={editor} error={error} busy={busy} onSave={save} onClose={() => { if (!busy) open(); }} />
      )}
    </Disclosure>
  );
}

function AdvisorEditor({ editor, error, busy, onSave, onClose }: {
  readonly editor: Editor;
  readonly error: string | undefined;
  readonly busy: boolean;
  onSave(change: AdvisorChange): void;
  onClose(): void;
}) {
  const { advisor } = editor;
  const computers = useRunners({ poll: false });
  const runners = computers.data?.runners ?? [];
  const runtimes = ISOLATED_PANEL_RUNTIMES.filter((runtime) => isolatedCatalogs(runners, runtime).length > 0);
  const [runtime, setRuntime] = useState<IsolatedPanelRuntime | undefined>(advisor?.runtime ?? runtimes[0]);
  // Pick the initial runtime once, even if a catalog refresh later changes which comes first.
  if (runtime === undefined && runtimes[0] !== undefined) setRuntime(runtimes[0]);
  const [name, setName] = useState(advisor?.name ?? "");
  const [model, setModel] = useState(advisor?.model ?? null);
  const [effort, setEffort] = useState(advisor?.effort ?? null);
  const [deleting, setDeleting] = useState(false);
  const catalogs = runtime === undefined ? [] : isolatedCatalogs(runners, runtime);
  const available = runtime !== undefined && catalogs.length > 0;
  const title = advisor === undefined ? "Add advisor" : `Edit ${advisor.name}`;

  return (
    <ModalDialog open title={title} onClose={onClose}>
      <form className="grid gap-3 p-4" onSubmit={(event) => {
        event.preventDefault();
        if (!available || deleting || busy) return;
        onSave({ save: { ...(advisor && { id: advisor.id }), name, runtime, model, effort } });
      }}>
        {deleting && advisor !== undefined ? (
          <p className="text-sm wrap-anywhere">
            Remove {advisor.name} from this channel?
            {editor.before.length === 1 ? " Agents here will have no advisors." :
              advisor.id === editor.before[0]?.id && ` ${editor.before[1]!.name} will be the default.`}
          </p>
        ) : (
          <>
            {runtimes.length > 0 && (
              <div className="flex min-w-0 flex-col gap-1">
                <span className={FIELD_LABEL}>Runtime</span>
                <Select
                  label="Advisor runtime"
                  value={runtime}
                  options={runtimes.map((value) => ({
                    value, label: panelRuntimeName(value), icon: <RuntimeIcon runtime={value} className="size-4" />,
                  }))}
                  disabled={busy}
                  className={`${FIELD} w-full`}
                  onChange={(value) => {
                    if (runtime === value) return;
                    setRuntime(value);
                    setModel(advisor && value === advisor.runtime ? advisor.model : null);
                    setEffort(advisor && value === advisor.runtime ? advisor.effort : null);
                  }}
                />
              </div>
            )}
            {!available && (
              <p className={FIELD_HELP} role="status">
                {computers.isPending ? "Loading runtimes…" : <>
                  {computers.isError ? messageOf(computers.error) : runtimes.length === 0 || runtime === undefined
                    ? "No available computer can run advisors in isolation."
                    : `${panelRuntimeName(runtime)} is unavailable. Choose another runtime.`}{" "}
                  <button type="button" className={INLINE_QUIET_BUTTON} disabled={computers.isFetching} onClick={() => void computers.refetch()}>
                    Try again
                  </button>
                </>}
              </p>
            )}
            {available && (
              <ModelPickers
                of="advisor"
                models={panelModelChoices(catalogs, model)}
                efforts={advisorEfforts(catalogs, model, effort)}
                model={model}
                effort={effort}
                disabled={busy}
                onModel={(value) => {
                  setModel(value);
                  if (!advisorEfforts(catalogs, value, null).options.some((option) => option.value === effort)) setEffort(null);
                }}
                onEffort={setEffort}
              />
            )}
            <label className="flex min-w-0 flex-col gap-1">
              <span className={FIELD_LABEL}>Name (optional)</span>
              <input className={`${FIELD} w-full`} autoCapitalize="none" autoComplete="off" spellCheck={false} disabled={busy}
                placeholder="Automatic" value={name} onChange={(event) => setName(event.target.value)} />
            </label>
          </>
        )}
        {error && <p role="alert" className={ALERT}>{error}</p>}
        <div className="flex flex-wrap items-center justify-end gap-2">
          {advisor && !deleting && (
            <button type="button" className={`${QUIET_BUTTON} mr-auto`} disabled={busy} onClick={() => setDeleting(true)}>Delete…</button>
          )}
          <button type="button" className={QUIET_BUTTON} disabled={busy} onClick={deleting ? () => setDeleting(false) : onClose}>Cancel</button>
          {deleting && advisor !== undefined ? (
            <button type="button" className={DANGER_BUTTON} disabled={busy} onClick={() => onSave({ remove: advisor.id })}>Delete advisor</button>
          ) : (
            <button type="submit" className={PRIMARY_BUTTON} disabled={busy || !available}>{advisor ? "Save" : "Add advisor"}</button>
          )}
        </div>
      </form>
    </ModalDialog>
  );
}
