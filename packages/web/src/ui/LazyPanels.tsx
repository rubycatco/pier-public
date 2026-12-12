import { hashForTarget } from "../routes.ts";
import type { AgentDetailsProps } from "./AgentDetails.tsx";
import type { ChannelDetailsPaneProps } from "./ChannelDetailsPane.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import type { MessageTracePaneProps } from "./MessageTracePane.tsx";
import type { TaskPaneProps } from "./TaskPane.tsx";

// Lazy-loaded secondary panels opened on demand from Conversation, Board, Activity, or Debug.
const LazyAgentDetails = createLazyComponent(async () => (await import("./AgentDetails.tsx")).AgentDetails);
const LazyChannelDetailsPane = createLazyComponent(
  async () => (await import("./ChannelDetailsPane.tsx")).ChannelDetailsPane,
);
const LazyMessageTracePane = createLazyComponent(
  async () => (await import("./MessageTracePane.tsx")).MessageTracePane,
);
const LazyTaskFlow = createLazyComponent(async () => (await import("./TaskFlow.tsx")).TaskFlow);
const LazyTaskPane = createLazyComponent(async () => (await import("./TaskPane.tsx")).TaskPane);
const LazyTaskPanel = createLazyComponent(async () => (await import("./TaskPanel.tsx")).TaskPanel);
const LazyTaskPhoneStrip = createLazyComponent(async () => (await import("./TaskPhonePanel.tsx")).TaskPhoneStrip);
const LazyTaskPhoneOverview = createLazyComponent(async () => (await import("./TaskPhonePanel.tsx")).TaskPhoneOverview);

/**
 * Compact lazy TaskPanel header banner for a Task workroom; on a phone (`phone`), only its one-line strip, the
 * overview going to the top of the messages through `LazyTaskOverviewSlot`.
 */
export function LazyTaskPanelSlot({ taskRef, phone = false }: { readonly taskRef: string; readonly phone?: boolean }) {
  return (
    <LazySlot resetKey={`task-panel:${taskRef}:${phone}`} label="task details" loadingLabel="Loading task details…" compact>
      {phone ? <LazyTaskPhoneStrip taskRef={taskRef} /> : <LazyTaskPanel taskRef={taskRef} />}
    </LazySlot>
  );
}

/** A phone's Task overview, at the top of the Task's messages. */
export function LazyTaskOverviewSlot({ taskRef }: { readonly taskRef: string }) {
  return (
    <LazySlot resetKey={`task-overview:${taskRef}`} label="task details" loadingLabel="Loading task details…" compact>
      <LazyTaskPhoneOverview taskRef={taskRef} />
    </LazySlot>
  );
}

/** Lazy TaskFlow view for a Task workroom's `?v=flow` tab. */
export function LazyTaskFlowSlot({ taskRef }: { readonly taskRef: string }) {
  return (
    <LazySlot resetKey={`task-flow:${taskRef}`} label="the task flow">
      <LazyTaskFlow taskRef={taskRef} />
    </LazySlot>
  );
}

/** Lazy `AgentDetails` side panel keeping the DM stream and composer usable while loading or on failure. */
export function LazyAgentDetailsPane(props: AgentDetailsProps) {
  return (
    <LazySlot
      resetKey={`agent-details:${props.handle}`}
      label="agent details"
      pane={{
        ariaLabel: `Details of @${props.handle}`,
        title: "Details",
        backHref: hashForTarget(`@${props.handle}`),
        backLabel: `Back to @${props.handle}`,
        maximized: props.maximized,
        maximizeLabel: "Maximize agent details",
        restoreLabel: "Restore agent details width",
        closeLabel: "Close agent details",
        hidden: props.hidden,
        onToggleMaximize: props.onToggleMaximize,
        onClose: props.onClose,
      }}
    >
      <LazyAgentDetails {...props} />
    </LazySlot>
  );
}

/** Lazy `ChannelDetailsPane` side panel keeping the channel stream and composer usable while loading or on failure. */
export function LazyChannelDetailsPaneSlot(props: ChannelDetailsPaneProps) {
  return (
    <LazySlot
      resetKey={`channel-details:${props.channel}`}
      label="channel details"
      pane={{
        ariaLabel: `Details of ${props.channel}`,
        title: "Details",
        backHref: hashForTarget(props.channel),
        backLabel: `Back to ${props.channel}`,
        maximized: props.maximized,
        maximizeLabel: "Maximize channel details",
        restoreLabel: "Restore channel details width",
        closeLabel: "Close channel details",
        hidden: props.hidden,
        onToggleMaximize: props.onToggleMaximize,
        onClose: props.onClose,
      }}
    >
      <LazyChannelDetailsPane {...props} />
    </LazySlot>
  );
}

/** Lazy `TaskPane` side panel keeping the parent view usable while loading or on failure. */
export function LazyTaskPaneSlot(props: TaskPaneProps) {
  const upperRef = props.taskRef.toUpperCase();
  return (
    <LazySlot
      resetKey={`task-pane:${upperRef}`}
      label={`task ${upperRef}`}
      pane={{
        ariaLabel: `Task ${upperRef}`,
        title: upperRef,
        backHref: props.backHref,
        backLabel: props.backLabel,
        maximized: props.maximized,
        maximizeLabel: `Maximize ${upperRef}`,
        restoreLabel: `Restore ${upperRef} width`,
        closeLabel: `Close ${upperRef}`,
        hidden: props.hidden,
        onToggleMaximize: props.onToggleMaximize,
        onClose: props.onClose,
      }}
    >
      <LazyTaskPane {...props} />
    </LazySlot>
  );
}

/** Lazy `MessageTracePane` side panel keeping the parent view usable while loading or on failure. */
export function LazyMessageTracePaneSlot(props: MessageTracePaneProps) {
  const seq = props.target.preview?.conv_seq;
  return (
    <LazySlot
      resetKey={`trace-pane:${props.target.messageId}`}
      label="the debug trace"
      pane={{
        ariaLabel:
          seq === undefined
            ? "Debug wake timeline for this event"
            : `Debug wake timeline for event ${seq}`,
        title: "Debug · This event",
        backLabel: "Back",
        maximized: props.maximized,
        maximizeLabel: "Maximize debug pane",
        restoreLabel: "Restore debug pane width",
        closeLabel: "Close debug pane",
        escapeTier: "overlay",
        onToggleMaximize: props.onToggleMaximize,
        onClose: props.onClose,
      }}
    >
      <LazyMessageTracePane {...props} />
    </LazySlot>
  );
}
