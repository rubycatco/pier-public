import {
  Component,
  createContext,
  lazy,
  Suspense,
  useContext,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from "react";

import type { EscapeLayerTier } from "../keyboard.ts";
import { createRetryableLoader, describeLazyLoadFailure } from "../pwa/lazyChunk.ts";
import { OUTLINE_BUTTON, PRIMARY_BUTTON } from "./bits.tsx";
import { SidePane } from "./SidePane.tsx";

/** DOM id of the Agent Details panel body, referenced by the DM header `Details` toggle. */
export const AGENT_DETAILS_ID = "agent-details";

/** DOM id of the Channel Details panel body, referenced by the channel header `Details` toggle. */
export const CHANNEL_DETAILS_ID = "channel-details";

const LazyRetryContext = createContext(0);
let nextLazyGeneration = 0;

/**
 * Wraps a dynamic component import so failed chunk fetches can be retried cleanly without
 * leaving `React.lazy` stuck on a cached rejection. Once resolved, renders synchronously.
 */
export function createLazyComponent<P extends object>(
  load: () => Promise<ComponentType<P>>,
): ComponentType<P> {
  const loader = createRetryableLoader(load);
  let generationForLazy = -1;
  let LazyComponent: ComponentType<P> | undefined;

  return function RetryableLazyView(props: P) {
    const loaded = loader.getLoaded();
    if (loaded !== undefined) {
      const Resolved = loaded;
      return <Resolved {...props} />;
    }
    const generation = useContext(LazyRetryContext);
    if (LazyComponent === undefined || generation !== generationForLazy) {
      generationForLazy = generation;
      LazyComponent = lazy(async () => ({ default: await loader.load() }));
    }
    const ActiveLazy = LazyComponent;
    return <ActiveLazy {...props} />;
  };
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
  readonly hidden?: boolean | undefined;
  readonly escapeTier?: EscapeLayerTier | undefined;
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
  readonly children: ReactNode;
}

interface LazyBoundaryState {
  readonly failed: boolean;
  readonly generation: number;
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
        className="flex flex-wrap items-center justify-between gap-2 border-b border-ink-200 bg-ink-50/70 px-4 py-2 text-xs dark:border-ink-800 dark:bg-ink-900/60"
      >
        <p className="min-w-0 text-red-700 dark:text-red-400">
          {copy.title} {copy.detail}
        </p>
        <div className="flex shrink-0 items-center gap-1.5">
          <button type="button" className={`${PRIMARY_BUTTON} px-2.5 py-1 text-xs`} onClick={onRetry}>
            Try again
          </button>
          <button
            type="button"
            className={`${OUTLINE_BUTTON} px-2.5 py-1 text-xs`}
            onClick={() => window.location.reload()}
          >
            Reload page
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="m-auto flex max-w-md flex-col items-center gap-3 p-6 text-center">
      <p role="alert" className="text-sm font-medium text-red-700 dark:text-red-400">
        {copy.title}
      </p>
      <p className="text-xs leading-relaxed text-ink-500 dark:text-ink-400">{copy.detail}</p>
      <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
        <button type="button" className={PRIMARY_BUTTON} onClick={onRetry}>
          Try again
        </button>
        <button type="button" className={OUTLINE_BUTTON} onClick={() => window.location.reload()}>
          Reload page
        </button>
      </div>
    </div>
  );
}

class LazyBoundary extends Component<Omit<LazySlotProps, "resetKey">, LazyBoundaryState> {
  override state: LazyBoundaryState = {
    failed: false,
    generation: ++nextLazyGeneration,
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
      generation: ++nextLazyGeneration,
    });
  };

  override render(): ReactNode {
    const { pane, compact = false, label = "this view", loadingLabel = "Loading…", children } = this.props;
    const { failed, generation } = this.state;

    const wrapInPane = (content: ReactNode): ReactNode =>
      pane === undefined ? (
        content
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
          {...(pane.hidden === undefined ? {} : { hidden: pane.hidden })}
          {...(pane.escapeTier === undefined ? {} : { escapeTier: pane.escapeTier })}
          onToggleMaximize={pane.onToggleMaximize}
          onClose={pane.onClose}
        >
          {content}
        </SidePane>
      );

    if (failed) {
      return wrapInPane(<LazyFallbackBox label={label} compact={compact} onRetry={this.retry} />);
    }

    const loadingNode = compact ? (
      <p className="border-b border-ink-200 px-4 py-2 text-xs text-ink-500 dark:border-ink-800">{loadingLabel}</p>
    ) : (
      <p className="m-auto p-4 text-sm text-ink-500">{loadingLabel}</p>
    );

    return (
      <LazyRetryContext value={generation}>
        <Suspense fallback={wrapInPane(loadingNode)}>{children}</Suspense>
      </LazyRetryContext>
    );
  }
}

/**
 * Suspends a lazy view or secondary panel and renders a recoverable error state if its chunk fails to load.
 * Keying the boundary on `resetKey` ensures switching views immediately unmounts the previous subtree even
 * while the incoming chunk suspends, and gives every new view a fresh retry generation.
 */
export function LazySlot({ resetKey, ...rest }: LazySlotProps) {
  return <LazyBoundary key={resetKey} {...rest} />;
}
