import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useId, useRef, useState, useSyncExternalStore, type FormEvent } from "react";

import { MAX_IDLE_STOP_MINUTES, type RunnerDto, type RunnersResponse } from "@pier/shared/protocol";
import { idleDefaultNote, parseIdleMinutes } from "../manage/idleStop.ts";
import { formatBootTimingLog, getBootTimingLog, subscribeBootTiming } from "../pwa/bootTiming.ts";
import { pushOutcomeText } from "../pwa/pushOutcomeText.ts";
import { hashForManageSection } from "../routes.ts";
import { AvatarPickerDialog } from "./AvatarPicker.tsx";
import {
  ALERT, Avatar, BackLink, FIELD, FIELD_HELP, FIELD_LABEL, HEADER, Icon, OUTLINE_BUTTON, PAGE_TITLE, PRESSED_BUTTON, PRIMARY_BUTTON,
} from "./bits.tsx";
import { reportFailure, toasts } from "./kit.tsx";
import { NOTE } from "./ManageShared.tsx";
import type { DeviceNotificationsState } from "./PushSettings.tsx";
import { messageOf, useRunners, useSession } from "./session.ts";
import { getTheme, setTheme, subscribeTheme, THEMES, type Theme } from "../theme.ts";
import { formatFullDateTime } from "../time.ts";
import { DisplayTimeZoneSection } from "./TimeZoneSettings.tsx";
import { TwoFactorSettings } from "./TwoFactorSettings.tsx";

const ROW = "flex flex-wrap items-center justify-between gap-x-5 gap-y-2 py-3";
const GROUP = "divide-y divide-ink-200 border-y border-ink-200 dark:divide-ink-800 dark:border-ink-800";
const TITLE = "mb-2 text-base font-semibold tracking-tight";

export function Settings({ notifications }: { readonly notifications: DeviceNotificationsState }) {
  const { me } = useSession();
  const [choosing, setChoosing] = useState(false);
  const changeAvatar = useRef<HTMLButtonElement>(null);
  return (
    <>
      <header className={HEADER}>
        <BackLink />
        <h1 className={PAGE_TITLE}>Settings</h1>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="mx-auto w-full max-w-3xl space-y-6 px-4 pt-4 pb-8 text-sm sm:px-6 sm:pt-6">
          <div className="flex items-center gap-3">
            <Avatar handle={me.handle} agent={false} size="medium" seed={me.avatar_seed} />
            <span className="min-w-0 flex-1 truncate font-semibold">@{me.handle}</span>
            <button ref={changeAvatar} type="button" className={OUTLINE_BUTTON} onClick={() => setChoosing(true)}>
              Change avatar
            </button>
            <AvatarPickerDialog open={choosing} onClose={() => setChoosing(false)} finalFocus={changeAvatar} />
          </div>
          <section aria-labelledby="settings-device">
            <h2 className={TITLE} id="settings-device">This device</h2>
            <div className={GROUP}>
              <ThemeSetting />
              <DisplayTimeZoneSection />
              <DeviceNotifications state={notifications} />
              <StartupTiming />
            </div>
          </section>
          {me.kind === "human" && <TwoFactorSettings />}
          {me.role === "owner" && me.kind === "human" && (
            <>
              <IdleTimers />
              <ManageLinks />
            </>
          )}
        </div>
      </div>
    </>
  );
}

function ThemeSetting() {
  const theme = useSyncExternalStore(subscribeTheme, getTheme);
  return (
    <div className={ROW}>
      <div>
        <h3 id="theme-label" className="font-semibold">Theme</h3>
        <p className={FIELD_HELP}>Both themes follow your device’s light or dark mode.</p>
      </div>
      <div role="radiogroup" aria-labelledby="theme-label" className="grid w-full grid-cols-2 gap-2 sm:w-72">
        {(Object.keys(THEMES) as Theme[]).map((value) => (
          <label
            key={value}
            className="flex min-h-10 cursor-pointer items-center justify-center gap-1 rounded-lg border border-ink-200 bg-white px-1 text-[13px] min-[360px]:gap-2 font-medium hover:border-ink-400 has-checked:border-ink-700 has-checked:font-semibold has-checked:ring-1 has-checked:ring-ink-700 dark:border-ink-700 dark:bg-ink-950 dark:hover:border-ink-400 dark:has-checked:border-ink-200 dark:has-checked:ring-ink-200"
          >
            <input
              type="radio"
              name="theme"
              value={value}
              checked={theme === value}
              onChange={() => setTheme(value)}
              className="size-3.5 shrink-0 accent-ink-900 dark:accent-ink-100"
            />
            <span aria-hidden="true" className="theme-sample" data-sample={value} />
            {THEMES[value]}
          </label>
        ))}
      </div>
    </div>
  );
}

const count = (n: number, noun: string): string => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** How long the last page loads on this device took (T-579); kept only in this browser. */
function StartupTiming() {
  const log = useSyncExternalStore(subscribeBootTiming, getBootTimingLog);
  const last = log.boots.at(-1);
  const copy = () => {
    const text = formatBootTimingLog(log, (at) => formatFullDateTime(new Date(at).toISOString()));
    if (navigator.clipboard?.writeText === undefined) {
      reportFailure("Could not copy the startup timing", "Clipboard access is not available in this browser.");
      return;
    }
    void navigator.clipboard.writeText(text).then(
      () => toasts.add({ title: "Copied the startup timing", timeout: 2500 }),
      (failure: unknown) => reportFailure("Could not copy the startup timing", messageOf(failure)),
    );
  };
  return (
    <div className={ROW}>
      <div className="min-w-48 flex-1">
        <h3 className="font-semibold">Startup timing</h3>
        <p className={FIELD_HELP}>
          {last === undefined
            ? "No page loads recorded on this device yet."
            : `Last load: readable after ${last.readable === null ? "more than 30 s" : `${(last.readable / 1000).toFixed(1)} s`}. Kept on this device only: ${count(log.boots.length, "load")}, ${count(log.resumes.length, "return")} from the background.`}
        </p>
      </div>
      <button type="button" className={OUTLINE_BUTTON} disabled={last === undefined} onClick={copy}>Copy</button>
    </div>
  );
}

function DeviceNotifications({ state }: { readonly state: DeviceNotificationsState }) {
  const { canSend } = useSession();
  const { resetDraft } = state;
  // An unsaved preview is dropped on leaving Settings, not on arriving: a reset on arrival runs after the page is
  // drawn and undid a choice made at once (T-754).
  useEffect(() => resetDraft, [resetDraft]);
  return (
    <>
      <div className={ROW}>
        <div className="min-w-48 flex-1">
          <h3 className="font-semibold">Harbour chime</h3>
          <p className={FIELD_HELP}>Play a sound in the background for mentions, direct messages and Tasks waiting on you.</p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" className={OUTLINE_BUTTON} onClick={state.previewChime}>Preview</button>
          <button
            type="button"
            role="switch"
            aria-checked={state.chimeEnabled}
            aria-label="Harbour chime"
            className={state.chimeEnabled ? PRESSED_BUTTON : OUTLINE_BUTTON}
            onClick={() => state.setChimeEnabled(!state.chimeEnabled)}
          >
            {state.chimeEnabled ? "Chime on" : "Chime off"}
          </button>
        </div>
      </div>
      <section aria-labelledby="settings-push" className="space-y-2.5 py-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="min-w-48 flex-1">
            <h3 id="settings-push" className="font-semibold">Device notifications</h3>
            <p className={FIELD_HELP}>Get a push notification when a Task needs your answer or approval, or a message mentions you (in a Task, while it is open), is sent to you directly, or replies to your Doc comment.</p>
          </div>
          {state.supported && (
            <button
              type="button"
              className={state.enabled ? OUTLINE_BUTTON : PRIMARY_BUTTON}
              disabled={state.busy || !canSend}
              onClick={() => void state.save(state.enabled)}
            >
              {state.enabled ? "Turn off notifications" : "Enable notifications"}
            </button>
          )}
        </div>
        {state.supported ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className={FIELD_LABEL} htmlFor="device-notification-preview">Notification preview</label>
            <div className="flex max-w-full flex-wrap items-center gap-2">
              <select
                id="device-notification-preview"
                className={FIELD}
                value={state.preview ? "show" : "hide"}
                onChange={(event) => state.setPreview(event.target.value === "show")}
                disabled={state.busy}
              >
                <option value="hide">Hide content</option>
                <option value="show">Show source and summary</option>
              </select>
              {state.enabled && state.preview !== state.savedPreview && (
                <button type="button" className={PRIMARY_BUTTON} disabled={state.busy || !canSend} onClick={() => void state.save(false)}>
                  Save preview
                </button>
              )}
            </div>
          </div>
        ) : (
          <p className={FIELD_HELP}>Push is unavailable here. On iPhone or iPad, add Pier to your Home Screen and open it there.</p>
        )}
        {state.error !== "" && <p role="alert" className={ALERT}>{state.error}</p>}
        <PushOutcomeSummary />
      </section>
    </>
  );
}

/** How this person's notifications fared lately on all their devices: shown with them off on this one too. */
function PushOutcomeSummary() {
  const { api } = useSession();
  const { data } = useQuery({ queryKey: ["push-outcomes"], queryFn: () => api.pushOutcomes() });
  return data === undefined ? null : <p className={FIELD_HELP} data-push-outcomes>{pushOutcomeText(data)}</p>;
}

function IdleTimers() {
  const query = useRunners();
  return (
    <section aria-labelledby="settings-timers">
      <h2 className={TITLE} id="settings-timers">Idle Runs</h2>
      <p className="mb-3 text-sm text-ink-600 dark:text-ink-300">
        Set how long new Runs can sit idle on each computer. Enter 0 to keep them open or clear the field to use the computer’s default.
      </p>
      {query.data === undefined ? (
        <p role="status" className={FIELD_HELP}>{query.isError ? messageOf(query.error) : "Loading computers…"}</p>
      ) : query.data.runners.length === 0 ? (
        <p className={FIELD_HELP}>No computers are paired yet.</p>
      ) : (
        <div className={GROUP}>
          {query.data.runners.map((runner) => <IdleTimer key={runner.id} runner={runner} />)}
        </div>
      )}
    </section>
  );
}

function IdleTimer({ runner }: { readonly runner: RunnerDto }) {
  const { api, canSend } = useSession();
  const queries = useQueryClient();
  const [draft, setDraft] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const noteId = useId();
  const value = draft ?? String(runner.idle_stop_minutes ?? "");
  const parsed = parseIdleMinutes(value);
  const disabled = busy || !canSend || runner.idle_stop_minutes === undefined;
  const canSave = !disabled && parsed !== undefined && parsed !== runner.idle_stop_minutes;

  async function save(event: FormEvent) {
    event.preventDefault();
    if (!canSave || parsed === undefined) return;
    setBusy(true);
    setError("");
    try {
      const { runner: updated } = await api.updateRunner(runner.id, { idle_stop_minutes: parsed });
      queries.setQueryData<RunnersResponse>(["manage", "runners"], (current) =>
        current && { runners: current.runners.map((item) => item.id === runner.id ? updated : item) },
      );
      setDraft(undefined);
      toasts.add({ title: `Saved the idle limit for ${runner.name}.`, timeout: 2500 });
      void queries.invalidateQueries({ queryKey: ["manage", "runners"] });
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className={ROW} onSubmit={(event) => void save(event)}>
      <div className="min-w-44 flex-1">
        <h3 className="font-semibold break-all">{runner.name}</h3>
        <p className={FIELD_HELP} id={noteId}>{idleDefaultNote(runner)}</p>
      </div>
      <div className="flex items-center gap-2">
        <input
          type="text"
          inputMode="numeric"
          aria-label={`Idle minutes on ${runner.name}`}
          aria-describedby={noteId}
          aria-invalid={parsed === undefined}
          className={`${FIELD} w-24 tabular-nums`}
          value={value}
          placeholder={runner.default_idle_stop_minutes?.toString() ?? "Default"}
          disabled={disabled}
          onChange={(event) => {
            setError("");
            setDraft(event.target.value);
          }}
        />
        <span className={NOTE}>min</span>
        <button className={PRIMARY_BUTTON} disabled={!canSave} type="submit">{busy ? "Saving…" : "Save"}</button>
      </div>
      {parsed === undefined && <p role="alert" className={ALERT}>Enter a whole number from 0 to {MAX_IDLE_STOP_MINUTES} or clear the field.</p>}
      {error !== "" && <p role="alert" className={ALERT}>{error}</p>}
    </form>
  );
}

const MANAGE_LINKS = [
  ["agents", "Agents", "Models, effort, runtimes and assignments"],
  ["computers", "Computers", "Task slots, pairing and account limits"],
  ["channels", "Channels", "Members, watching and guides"],
  ["repeating-wakes", "Repeating wakes", "Schedules and cancellations"],
  ["github", "GitHub", "Pull request results within seconds"],
] as const;

function ManageLinks() {
  return (
    <section aria-labelledby="settings-manage">
      <h2 id="settings-manage" className={TITLE}>Manage</h2>
      <div className="grid gap-x-6 sm:grid-cols-2">
        {MANAGE_LINKS.map(([section, title, note]) => (
          <a key={section} className="flex items-center justify-between gap-3 border-t border-ink-200 py-3 hover:text-signal-700 dark:border-ink-800 dark:hover:text-signal-400" href={hashForManageSection(section)}>
            <div>
              <span className="font-semibold">{title}</span>
              <p className={FIELD_HELP}>{note}</p>
            </div>
            <Icon name="next" className="size-4 shrink-0 text-ink-400" />
          </a>
        ))}
      </div>
    </section>
  );
}
