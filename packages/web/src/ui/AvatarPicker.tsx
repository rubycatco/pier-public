import type { Dialog } from "@base-ui/react/dialog";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

import {
  AGENT_PORTRAITS,
  CAT_PORTRAITS,
  DINER_PORTRAITS,
  HUMAN_PORTRAITS,
  NIGHT_WATCH_PORTRAITS,
  TIDEPOOL_PORTRAITS,
  WOODLAND_POST_PORTRAITS,
  WORKSHOP_PORTRAITS,
  type MeResponse,
} from "@pier/shared/protocol";

import { PORTRAIT_NAMES } from "../pixel/portraitNames.ts";
import { queryRefresherOf, refreshActorQueries } from "../sync/queryRefresh.ts";
import { saveSessionActor } from "../session.ts";
import { ALERT, Avatar, GROUP_LABEL, Icon, OUTLINE_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { ModalDialog } from "./kit.tsx";
import { messageOf, useSession } from "./session.ts";

const AGENT_GROUPS = [
  { name: "Cats", portraits: CAT_PORTRAITS },
  { name: "Tidepool", portraits: TIDEPOOL_PORTRAITS },
  { name: "Workshop", portraits: WORKSHOP_PORTRAITS },
  { name: "Woodland Post", portraits: WOODLAND_POST_PORTRAITS },
  { name: "Pier Diner", portraits: DINER_PORTRAITS },
  { name: "Night Watch", portraits: NIGHT_WATCH_PORTRAITS },
];

export function AvatarPickerDialog({
  open,
  onClose,
  finalFocus,
  agent,
}: {
  readonly open: boolean;
  onClose(): void;
  readonly finalFocus?: Dialog.Popup.Props["finalFocus"];
  readonly agent?: { readonly handle: string; readonly saved: string | null };
}) {
  const { api, me, canSend, offline } = useSession();
  const queries = useQueryClient();
  const handle = agent?.handle ?? me.handle;
  const saved = agent === undefined ? me.avatar_seed ?? null : agent.saved;
  const savedButton = useRef<HTMLButtonElement>(null);
  const [choice, setChoice] = useState(saved);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setChoice(saved);
      setError(null);
    }
  }, [open, handle, saved]);

  const agentChoice = AGENT_PORTRAITS.find((id) => id === choice);
  const selected = agent === undefined ? HUMAN_PORTRAITS.find((id) => id === choice) : agentChoice;
  const disabled = choice === saved || (choice !== null && selected === undefined) || saving || !canSend || offline;
  const previewName = choice === null ? "Default avatar" : selected === undefined ? "Current avatar" : PORTRAIT_NAMES[selected];
  async function save() {
    if (disabled) return;
    setSaving(true);
    setError(null);
    try {
      if (agent === undefined) {
        const updated = await api.updateMe({ avatar_seed: choice });
        queries.setQueryData<MeResponse>(["me"], (old) => ({ ...old, ...updated }));
        saveSessionActor(updated.actor);
      } else {
        await api.updateAgent(handle, { avatar_seed: agentChoice ?? null });
      }
      void refreshActorQueries(queryRefresherOf(queries));
      onClose();
    } catch (caught) {
      setError(messageOf(caught));
    } finally {
      setSaving(false);
    }
  }

  function option(id: keyof typeof PORTRAIT_NAMES) {
    return (
      <button
        key={id}
        ref={saved === id ? savedButton : undefined}
        type="button"
        aria-pressed={choice === id}
        aria-label={PORTRAIT_NAMES[id]}
        title={PORTRAIT_NAMES[id]}
        disabled={saving}
        onClick={() => { setChoice(id); setError(null); }}
        className={`relative flex items-center justify-center rounded-lg border border-ink-200 bg-white hover:bg-ink-50 aria-pressed:border-signal-500 aria-pressed:bg-signal-50 aria-pressed:ring-2 aria-pressed:ring-signal-500 dark:border-ink-700 dark:bg-ink-900 dark:hover:bg-ink-800 dark:aria-pressed:bg-signal-950 ${agent === undefined ? "py-2" : "py-1"}`}
      >
        <Avatar handle={handle} agent={agent !== undefined} size={agent === undefined ? "medium" : "normal"} seed={id} />
        {choice === id && (
          <span className="absolute -top-1 -right-1 rounded-full bg-signal-600 p-0.5 text-white">
            <Icon name="check" className="size-3.5" />
          </span>
        )}
      </button>
    );
  }

  const footer = (
    <footer className="shrink-0 border-t border-ink-200 px-4 py-3 dark:border-ink-700">
      {error !== null && <p role="alert" className={`mb-2 max-h-20 overflow-y-auto ${ALERT}`}>{error}</p>}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button type="button" className={QUIET_BUTTON} disabled={choice === null || saving}
          onClick={() => { setChoice(null); setError(null); }}>
          Reset to default
        </button>
        <div className="flex items-center gap-2">
          <button type="button" className={OUTLINE_BUTTON} disabled={saving} onClick={onClose}>Cancel</button>
          <button type="button" className={PRIMARY_BUTTON} disabled={disabled} onClick={() => void save()}>
            {saving ? "Saving…" : "Save"}
          </button>
        </div>
      </div>
    </footer>
  );

  return (
    <ModalDialog
      open={open}
      size={agent === undefined ? "default" : "medium"}
      initialFocus={agent === undefined || saved === null ? undefined : savedButton}
      onClose={() => { if (!saving) onClose(); }}
      finalFocus={finalFocus}
      footer={agent === undefined ? undefined : footer}
      title={agent === undefined ? "Your avatar" : (
        <span className="flex items-center gap-3">
          <Avatar handle={handle} agent size="medium" seed={choice} />
          <span className="flex min-w-0 flex-col justify-center max-sm:min-h-14">
            Avatar for @{handle}
            <span className="text-sm font-normal text-ink-500 max-sm:leading-4 dark:text-ink-400">{previewName}</span>
          </span>
        </span>
      )}
    >
      {agent === undefined ? (
        <div className="space-y-4 p-4">
          <div className="flex items-center gap-3">
            <Avatar handle={handle} agent={false} size="large" seed={choice} />
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold">@{handle}</p>
              <p className="text-sm text-ink-500 dark:text-ink-400">{previewName}</p>
            </div>
          </div>
          <div className="grid grid-cols-4 gap-2">{HUMAN_PORTRAITS.map(option)}</div>
        </div>
      ) : (
        <div className="grid gap-x-4 gap-y-3 px-4 py-3 sm:grid-cols-2">
          {AGENT_GROUPS.map(({ name, portraits }) => (
            <fieldset key={name} className="min-w-0">
              <legend className={`mb-1 ${GROUP_LABEL}`}>{name}</legend>
              <div className="grid grid-cols-6 gap-2 max-[360px]:gap-x-1">{portraits.map(option)}</div>
            </fieldset>
          ))}
        </div>
      )}
      {agent === undefined && footer}
    </ModalDialog>
  );
}
