import {
  Component,
  createContext,
  lazy,
  Suspense,
  useContext,
  useState,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from "react";

import { ALERT_TEXT, OUTLINE_BUTTON, PRIMARY_BUTTON, PAGE_NOTICE } from "@pier/design/bits";

import { createRetryableLoader, describeLazyLoadFailure } from "../pwa/lazyChunk.ts";
import { reloadFromNetwork } from "../pwa/serviceWorker.ts";
import { SidePane } from "./SidePane.tsx";

/** DOM id of the Agent Details panel body, referenced by the DM header `Details` toggle. */
export const AGENT_DETAILS_ID = "agent-details";

/** DOM id of the Channel Details panel body, referenced by the channel header `Details` toggle. */
export const CHANNEL_DETAILS_ID = "channel-details";

/** One try at loading by one boundary: a new one after a failure loads again. */
type LazyAttempt = object;

const LazyAttemptContext = createContext<LazyAttempt>({});

/**
 * Wraps a dynamic component import so failed chunk fetches can be retried cleanly without
 * leaving `React.lazy` stuck on a cached rejection. Once resolved, renders synchronously.
 */
export function createLazyComponent<P extends object>(
  load: () => Promise<ComponentType<P>>,
): ComponentType<P> & { preload(): void } {
  const loader = createRetryableLoader(load);
  // Each boundary keeps its own. Sharing one, two boundaries waiting for the same chunk would replace each other's on
  // every render, so neither would see that it failed, and both would ask for it again without end.
  const lazyByAttempt = new WeakMap<LazyAttempt, ComponentType<P>>();

  function RetryableLazyView(props: P) {
    const attempt = useContext(LazyAttemptContext);
    // Only take the synchronous shortcut at mount. Switching from the lazy wrapper to the
    // resolved component on a later render would remount the page, losing its focus and state.
    const [Resolved] = useState(() => loader.getLoaded());
    if (Resolved !== undefined) return <Resolved {...props} />;

    let ActiveLazy = lazyByAttempt.get(attempt);
    if (ActiveLazy === undefined) {
      ActiveLazy = lazy(async () => ({ default: await loader.load() }));
      lazyByAttempt.set(attempt, ActiveLazy);
    }
    return <ActiveLazy {...props} />;
  }
  // Fetched ahead, it draws at once where it is first shown; a failure here is met again, and shown, there.
  return Object.assign(RetryableLazyView, { preload: () => void loader.load().catch(() => undefined) });
}

export interface LazySidePaneShell {
  readonly ariaLabel: string;
  readonly title: string;
  readonly backHref?: string | undefined;
  readonly backLabel: string;
  readonly maximized: boolean;
  readonly maximizeLabel: string;
  readonly restoreLabel: string;
  readonly closeLabel: string;
  onToggleMaximize(): void;
  onClose(): void;
}

export interface LazySlotProps {
  /** Resets any caught load failure whenever the user switches to a different view or item. */
  readonly resetKey: string;
  /** Short lowercase noun phrase used in error copy, e.g. `"this page"` or `"the editor"`. */
  readonly label?: string | undefined;
  readonly loadingLabel?: string | undefined;
  /** Renders loading and failure states inside a right-hand `SidePane` so the main channel stays usable. */
  readonly pane?: LazySidePaneShell | undefined;
  /** Compact inline layout for header banners such as `TaskPanel`. */
  readonly compact?: boolean | undefined;
  /**
   * For optional notices: shows nothing while loading or after a failure, and tries again when the page
   * returns to the foreground or the network comes back.
   */
  readonly quiet?: boolean | undefined;
  /** Shown while loading and after a failure, which is tried again as a `quiet` one is: such as a block's source until what draws it arrives. */
  readonly fallback?: ReactNode;
  /** Stands over the words while loading and after a failure: the empty header of the page to come. */
  readonly top?: ReactNode;
  readonly children: ReactNode;
}

interface LazyBoundaryState {
  readonly failed: boolean;
  readonly attempt: LazyAttempt;
}

function LazyFallbackBox({
  label,
  compact,
  onRetry,
}: {
  readonly label: string;
  readonly compact: boolean;
  onRetry(): void;
}) {
  const online = typeof navigator === "undefined" ? true : navigator.onLine !== false;
  const copy = describeLazyLoadFailure(label, online);
  if (compact) {
    return (
      <div
        role="alert"
        className="flex flex-wrap items-center justify-between gap-2 border-b border-hairline bg-ink-50/70 px-4 py-2 text-xs dark:bg-ink-900/60"
      >
        <p className={`min-w-0 ${ALERT_TEXT}`}>
          {copy.title} {copy.detail}
        </p>
        <div className="flex shrink-0 items-center gap-1.5">
          <button type="button" className={`${PRIMARY_BUTTON} px-2.5 py-1 text-xs`} onClick={onRetry}>
            Try again
          </button>
          <button
            type="button"
            className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
            onClick={() => reloadFromNetwork()}
          >
            Reload page
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="m-auto flex max-w-md flex-col items-center gap-3 p-6 text-center">
      <p role="alert" className={`text-sm font-medium ${ALERT_TEXT}`}>
        {copy.title}
      </p>
      <p className="text-xs leading-relaxed text-ink-500 dark:text-ink-400">{copy.detail}</p>
      <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
        <button type="button" className={PRIMARY_BUTTON} onClick={onRetry}>
          Try again
        </button>
        <button type="button" className={OUTLINE_BUTTON} onClick={() => reloadFromNetwork()}>
          Reload page
        </button>
      </div>
    </div>
  );
}

class LazyBoundary extends Component<Omit<LazySlotProps, "resetKey">, LazyBoundaryState> {
  override state: LazyBoundaryState = {
    failed: false,
    attempt: {},
  };

  static getDerivedStateFromError(): Partial<LazyBoundaryState> {
    return { failed: true };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("Failed to load lazy view:", error, info.componentStack);
  }

  private readonly retry = (): void => {
    this.setState({
      failed: false,
      attempt: {},
    });
  };

  private readonly retryWhenBack = (): void => {
    if (this.state.failed && document.visibilityState === "visible") this.retry();
  };

  override componentDidUpdate(): void {
    const listen = (this.props.quiet === true || this.props.fallback !== undefined) && this.state.failed;
    const method = listen ? "addEventListener" : "removeEventListener";
    document[method]("visibilitychange", this.retryWhenBack);
    window[method]("online", this.retryWhenBack);
  }

  override componentWillUnmount(): void {
    document.removeEventListener("visibilitychange", this.retryWhenBack);
    window.removeEventListener("online", this.retryWhenBack);
  }

  override render(): ReactNode {
    const { pane, compact = false, quiet = false, label = "this view", loadingLabel = "Loading…", fallback, top, children } = this.props;
    const { failed, attempt } = this.state;

    const wrapInPane = (content: ReactNode): ReactNode =>
      pane === undefined ? (
        // Some pages lie in a row, to have a pane beside them.
        top === undefined ? content : <div className="flex min-h-0 min-w-0 flex-1 flex-col">{top}{content}</div>
      ) : (
        <SidePane
          ariaLabel={pane.ariaLabel}
          title={pane.title}
          backHref={pane.backHref}
          backLabel={pane.backLabel}
          maximized={pane.maximized}
          maximizeLabel={pane.maximizeLabel}
          restoreLabel={pane.restoreLabel}
          closeLabel={pane.closeLabel}
          onToggleMaximize={pane.onToggleMaximize}
          onClose={pane.onClose}
        >
          {content}
        </SidePane>
      );

    if (failed) {
      if (fallback !== undefined) return fallback;
      if (quiet) return null;
      return wrapInPane(<LazyFallbackBox label={label} compact={compact} onRetry={this.retry} />);
    }

    const loadingNode = fallback !== undefined ? fallback : quiet ? null : compact ? (
      <p className="border-b border-hairline px-4 py-2 text-xs text-ink-500">{loadingLabel}</p>
    ) : (
      <p className={PAGE_NOTICE}>{loadingLabel}</p>
    );

    return (
      <LazyAttemptContext value={attempt}>
        <Suspense fallback={wrapInPane(loadingNode)}>{children}</Suspense>
      </LazyAttemptContext>
    );
  }
}

/**
 * Suspends a lazy view or secondary panel and renders a recoverable error state if its chunk fails to load.
 * Keying the boundary on `resetKey` ensures switching views immediately unmounts the previous subtree even
 * while the incoming chunk suspends, and gives every new view a fresh attempt.
 */
export function LazySlot({ resetKey, ...rest }: LazySlotProps) {
  return <LazyBoundary key={resetKey} {...rest} />;
}
