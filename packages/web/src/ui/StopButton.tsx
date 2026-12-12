import { useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";

import { DANGER_BUTTON, OUTLINE_BUTTON } from "./bits.tsx";
import { messageOf } from "./session.ts";

/** A row's description, and a button that asks once before it stops something for good. */
export function StopButton({
  label,
  ariaLabel,
  confirm,
  busy = "Stopping…",
  confirmNote,
  stop,
  children,
}: {
  readonly label: string;
  readonly ariaLabel: string;
  readonly confirm: string;
  /** What the button says while it is being done. */
  readonly busy?: string;
  /** Shown only once the user clicks `Stop` and is confirming the destructive action. */
  readonly confirmNote?: string | undefined;
  /** Rejected, its message is shown in the row. */
  readonly stop: () => Promise<unknown>;
  readonly children?: ReactNode;
}) {
  const queries = useQueryClient();
  const [asking, setAsking] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [problem, setProblem] = useState<string>();

  const confirmed = (): void => {
    setStopping(true);
    setProblem(undefined);
    stop()
      .then(() => queries.invalidateQueries({ queryKey: ["runs"] }))
      .catch((failure: unknown) => {
        setProblem(messageOf(failure));
        setStopping(false);
        setAsking(false);
      });
  };

  return (
    <>
      <div className="min-w-0 flex-1">
        {children}
        {asking && confirmNote !== undefined && (
          <p className="mt-1 text-xs break-words text-ink-500 dark:text-ink-400">{confirmNote}</p>
        )}
        {problem !== undefined && (
          <p role="alert" className="mt-1 text-sm text-red-700 dark:text-red-400">
            {problem}
          </p>
        )}
      </div>
      {asking ? (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" disabled={stopping} onClick={confirmed} className={DANGER_BUTTON}>
            {stopping ? busy : confirm}
          </button>
          <button type="button" disabled={stopping} className={OUTLINE_BUTTON} onClick={() => setAsking(false)}>
            Keep it
          </button>
        </div>
      ) : (
        <button type="button" className={OUTLINE_BUTTON} onClick={() => setAsking(true)} aria-label={ariaLabel}>
          {label}
        </button>
      )}
    </>
  );
}
