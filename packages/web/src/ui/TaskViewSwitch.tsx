import { PRESSED_BUTTON, QUIET_BUTTON } from "./bits.tsx";

export type TaskView = "conversation" | "flow";

/** Conversation or Flow: what a Task's page shows under its overview. */
export function TaskViewSwitch({
  view,
  onChange,
  taskRef,
}: {
  readonly view: TaskView;
  readonly onChange: (view: TaskView) => void;
  readonly taskRef: string;
}) {
  return (
    <div
      role="group"
      aria-label={`What to show of ${taskRef}`}
      className="flex shrink-0 items-center gap-1 border-b border-ink-200 px-4 py-1.5 dark:border-ink-800"
    >
      {(["conversation", "flow"] as const).map((each) => (
        <button
          key={each}
          type="button"
          aria-pressed={view === each}
          onClick={() => onChange(each)}
          className={`${view === each ? PRESSED_BUTTON : QUIET_BUTTON} px-2 py-0.5`}
        >
          {each === "conversation" ? "Conversation" : "Flow"}
        </button>
      ))}
    </div>
  );
}
