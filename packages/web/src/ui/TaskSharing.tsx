import { Fragment, useRef, useState } from "react";
import type { RunnerDto } from "@pier/shared/protocol";
import { ALERT_TEXT, CHIP, OUTLINE_BUTTON, PANEL, PRESSED_BUTTON, PRIMARY_BUTTON, QUIET_BUTTON, TONE } from "@pier/design/bits";
import { reportFailure } from "@pier/design/kit";

import { sharesTasks, taskSharing, type TaskSharing as Sharing } from "../manage/taskSharing.ts";
import { Warning } from "./ComputerAttention.tsx";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { NOTE, useKeepRunner, useRefresh } from "./ManageShared.tsx";
import { messageOf, useSession } from "./session.ts";

const TEXT = "text-xs break-words text-ink-700 dark:text-ink-300";

/**
 * Whether new Tasks of agents on other computers may start on this one, and those of its own agents on the others. It
 * changes only once its owner has read what either means, and says what is missing while it does nothing.
 */
export function TaskSharing({ runner, runners }: { readonly runner: RunnerDto; readonly runners: readonly RunnerDto[] }) {
  const { api, me } = useSession();
  const keep = useKeepRunner();
  const refresh = useRefresh();
  const [asked, setAsked] = useState<"on" | "off">();
  const [saving, setSaving] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const on = sharesTasks(runner);
  const to = on ? "off" : "on";
  // Somebody else may have changed it since: then there is nothing left to confirm.
  const confirming = asked === to;
  const cancel = (): void => {
    setAsked(undefined);
    trigger.current?.focus();
  };
  useEscapeLayer(confirming && !saving, cancel, "overlay");
  if (runner.open === undefined) return null;
  const owner = me.kind === "human" && me.role === "owner";
  const sharing = taskSharing(runner, runners);

  const save = async (): Promise<void> => {
    setSaving(true);
    try {
      const { runner: updated } = await api.updateRunner(runner.id, { open: !on });
      keep(updated);
      cancel();
    } catch (error) {
      reportFailure(`Sharing new Tasks was not turned ${to} on ${runner.name}`, messageOf(error));
    } finally {
      setSaving(false);
      refresh();
    }
  };

  return (
    <section aria-label={`Sharing new Tasks on ${runner.name}`} className="space-y-2 border-t border-hairline pt-3">
      <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
        <h3 className="text-xs font-medium text-ink-700 dark:text-ink-300">Share new Tasks with other computers</h3>
        <span className={`${CHIP} ${on ? TONE.active : TONE.neutral}`}>{on ? "On" : "Off"}</span>
        {owner && (
          <button
            ref={trigger}
            type="button"
            aria-expanded={confirming}
            aria-label={`Turn ${to} sharing new Tasks on ${runner.name}`}
            className={`${confirming ? PRESSED_BUTTON : OUTLINE_BUTTON} ml-auto`}
            // Not disabled while it saves: the focus comes back here then.
            onClick={() => { if (!saving) setAsked(confirming ? undefined : to); }}
          >
            Turn {to}
          </button>
        )}
      </div>
      {on ? (
        <Standing sharing={sharing} />
      ) : (
        !confirming && <p className={NOTE}>New Tasks of agents on other computers do not start here, and those of agents here stay here.</p>
      )}
      {confirming && (
        <div role="group" aria-label={`Turn ${to} sharing new Tasks on ${runner.name}?`} className={`${PANEL} space-y-2 p-3`}>
          {on ? (
            <p className={TEXT}>
              New Tasks of agents on other computers will no longer start on <strong>{runner.name}</strong>, and those of agents here will stay here. Tasks
              already begun here still come back here until they are done.
            </p>
          ) : (
            <p className={TEXT}>
              New Tasks of agents on other computers can start on <strong>{runner.name}</strong>, and those of agents here on the others that share.
            </p>
          )}
          <p className={TEXT}>
            When Pier sends an agent to another computer, that computer can read and change the agent&apos;s entire memory. If work starts, access lasts for 7
            days after the session ends. Each session in which work resumes restarts that period.{" "}
            <strong>You can&apos;t revoke access early.</strong>
          </p>
          {!on && <Standing sharing={sharing} />}
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" className={PRIMARY_BUTTON} disabled={saving} onClick={() => void save()}>
              {saving ? "Saving…" : `Turn ${to} sharing`}
            </button>
            <button type="button" className={QUIET_BUTTON} disabled={saving} onClick={cancel}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </section>
  );
}

/** Where new Tasks can start now, or what is missing. */
function Standing({ sharing: { works, moves, missing } }: { readonly sharing: Sharing }) {
  return (
    <div className={`space-y-1 ${NOTE}`}>
      {!works && (
        <p className={`flex items-center gap-1 font-medium ${ALERT_TEXT}`}>
          <Warning />
          No effect yet
        </p>
      )}
      {[...moves, ...missing].map((sentence) => <p key={sentence} className="break-words"><Sentence text={sentence} /></p>)}
    </div>
  );
}

function Sentence({ text }: { readonly text: string }) {
  return text.split("`").map((part, index) => index % 2 === 1 ? <code key={index} className="font-mono">{part}</code> : <Fragment key={index}>{part}</Fragment>);
}
