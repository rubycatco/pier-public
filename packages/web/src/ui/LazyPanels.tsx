import { hashForTarget } from "../routes.ts";
import type { AgentDetailsProps } from "./AgentDetails.tsx";
import type { ChannelDetailsPaneProps } from "./ChannelDetailsPane.tsx";
import type { DecisionContextProps } from "./DecisionContext.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import type { MessageTracePaneProps } from "./MessageTracePane.tsx";
import type { SignInNoticesProps } from "./SignInNotices.tsx";
import type { TaskPaneProps } from "./TaskPane.tsx";

// Lazy-loaded secondary panels opened on demand from Conversation, Board, Activity, or Debug.
const LazyAgentDetails = createLazyComponent(async () => (await import("./AgentDetails.tsx")).AgentDetails);
const LazyChannelDetailsPane = createLazyComponent(
  async () => (await import("./ChannelDetailsPane.tsx")).ChannelDetailsPane,
);
const LazyMessageTracePane = createLazyComponent(
  async () => (await import("./MessageTracePane.tsx")).MessageTracePane,
);
const LazyDecisionContext = createLazyComponent(async () => (await import("./DecisionContext.tsx")).DecisionContext);
const LazyTaskLinks = createLazyComponent(async () => (await import("./TaskLinks.tsx")).TaskLinks);
const LazyTaskPane = createLazyComponent(async () => (await import("./TaskPane.tsx")).TaskPane);
const LazyTaskPanel = createLazyComponent(async () => (await import("./TaskPanel.tsx")).TaskPanel);
const LazyTaskPhoneStrip = createLazyComponent(async () => (await import("./TaskPhonePanel.tsx")).TaskPhoneStrip);
const LazyTaskPhoneOverview = createLazyComponent(async () => (await import("./TaskPhonePanel.tsx")).TaskPhoneOverview);
const LazySignInNoticesView = createLazyComponent(async () => (await import("./SignInNotices.tsx")).SignInNotices);

/**
 * Notices about this device's sign-in, loaded after the page: they matter days ahead, so they take no room in
 * the first load and show nothing while loading; if the load fails, nothing shows until it is tried again when
 * the page returns to the foreground or the network comes back.
 */
export function LazySignInNotices(props: SignInNoticesProps) {
  return (
    <LazySlot resetKey="sign-in-notices" quiet>
      <LazySignInNoticesView {...props} />
    </LazySlot>
  );
}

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

/**
 * Lazy Map (T-679) of a Task (`?v=links`), a Doc or a thread: `center` is `T-42`, `D-12` or `<conversation id>:<seq>`.
 * A Task's also says where it is now and holds its Flow.
 */
export function LazyTaskLinksSlot({
  center,
  name,
  inSidebar = false,
  mentionsOf,
}: {
  readonly center: string;
  readonly name?: string | undefined;
  readonly inSidebar?: boolean;
  /** A thread's message (`#general:12`), whose mentions are listed rather than the thread's. */
  readonly mentionsOf?: string | undefined;
}) {
  return (
    <LazySlot resetKey={`links:${center}`} label="the map">
      <LazyTaskLinks center={center} name={name} inSidebar={inSidebar} mentionsOf={mentionsOf} />
    </LazySlot>
  );
}

/** The "All context" view of a request (T-691), over the page; nothing shows while it loads. */
export function LazyDecisionContextSlot(props: DecisionContextProps) {
  return (
    <LazySlot resetKey={`decision-context:${props.taskRef}`} quiet>
      <LazyDecisionContext {...props} />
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
        backHref: props.manageHref ?? hashForTarget(`@${props.handle}`),
        backLabel: props.manageHref ? "Back to Manage" : `Back to @${props.handle}`,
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
