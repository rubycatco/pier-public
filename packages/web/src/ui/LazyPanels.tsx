import { createRetryableLoader } from "../pwa/lazyChunk.ts";
import { hashForTarget } from "../routes.ts";
import type { RefMarks } from "../tasks/refMarks.ts";
import type { AgentDetailsProps } from "./AgentDetails.tsx";
import type { ChannelDetailsPaneProps } from "./ChannelDetailsPane.tsx";
import type { DecisionContextProps } from "./DecisionContext.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import type { SignInNoticesProps } from "./SignInNotices.tsx";
import type { TaskPaneProps } from "./TaskPane.tsx";

/**
 * Loads `liveTasks.ts`, for all that use it. Where it cannot be loaded they do without, and the page is not reloaded for
 * it, as it may be for a plain `import()` (`installPreloadErrorRecovery`).
 */
export const liveTasks = createRetryableLoader(() => import("./liveTasks.ts"));

// Lazy-loaded secondary panels opened on demand from Conversation, Board, or Activity.
const LazyAgentDetails = createLazyComponent(async () => (await import("./AgentDetails.tsx")).AgentDetails);
const LazyChannelDetailsPane = createLazyComponent(
  async () => (await import("./ChannelDetailsPane.tsx")).ChannelDetailsPane,
);
const LazyDecisionContext = createLazyComponent(async () => (await import("./DecisionContext.tsx")).DecisionContext);
const LazyTaskPane = createLazyComponent(async () => (await import("./TaskPane.tsx")).TaskPane);
const LazyTaskPanel = createLazyComponent(async () => (await import("./TaskPanel.tsx")).TaskPanel);
const LazyTaskPhoneStrip = createLazyComponent(async () => (await import("./TaskPhonePanel.tsx")).TaskPhoneStrip);
const LazyTaskPhoneOverview = createLazyComponent(async () => (await import("./TaskPhonePanel.tsx")).TaskPhoneOverview);
const LazyRefMarksFeed = createLazyComponent(async () => (await liveTasks.load()).RefMarksFeed);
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

/** What finds the marks of the Tasks named on the page. Without it their numbers keep the mark of a plain Task. */
export function LazyRefMarks({ onReady }: { onReady(marks: RefMarks): void }) {
  return (
    <LazySlot resetKey="ref-marks" quiet>
      <LazyRefMarksFeed onReady={onReady} />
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

/** The "All context" view of a request (T-691), over the page; nothing shows while it loads. */
export function LazyDecisionContextSlot(props: DecisionContextProps) {
  return (
    <LazySlot resetKey={`decision-context:${props.taskRef}:${props.eventId}`} quiet>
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
        backHref: props.origin?.href ?? hashForTarget(`@${props.handle}`),
        backLabel: props.origin?.label ?? `Back to @${props.handle}`,
        maximized: props.maximized,
        maximizeLabel: "Maximize agent details",
        restoreLabel: "Restore agent details width",
        closeLabel: "Close agent details",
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
        onToggleMaximize: props.onToggleMaximize,
        onClose: props.onClose,
      }}
    >
      <LazyTaskPane {...props} />
    </LazySlot>
  );
}
