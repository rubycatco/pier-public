import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from "react";

import { DOC_REF_PATTERN, TASK_REF_PATTERN } from "@pier/shared/protocol";
import { BackLink, HEADER, Icon, ICON_BUTTON, ICON_TOGGLE_BUTTON, PAGE_REF, PAGE_TITLE } from "@pier/design/bits";
import { MoreMenu, Tip, type MenuAction } from "@pier/design/kit";

import {
  clampSidePaneWidth,
  maxDockedSidePaneWidth,
  maxSidePaneWidth,
  MIN_SIDE_PANE_WIDTH,
  resolveSidePaneWidth,
  SIDE_PANE_KEY_STEP,
  sidePaneMainClass,
  sidePaneSectionClass,
  sidePaneWidthStore,
} from "../sidePane.ts";
import { topBar } from "../topBar.ts";
import { SkyStrip } from "./SkyStrip.tsx";
import { isPlainLeftClick } from "../routes.ts";
import { InsidePane, usePane } from "./PaneContext.ts";
import { useEscapeLayer } from "./KeyboardShortcuts.tsx";
import { ResizeHandle } from "./ResizeHandle.tsx";

export { sidePaneMainClass };

/** The desktop counterpart of the phone menu's full-page action. */
export function PanePageLink({ href, label }: { readonly href: string; readonly label: string }) {
  return (
    <Tip label={label}>
      <a href={href} aria-label={label} className={ICON_BUTTON}>
        <Icon name="open" />
      </a>
    </Tip>
  );
}

export interface SidePaneProps {
  readonly ariaLabel: string;
  readonly title: string;
  /** On a wide screen `subtitle` already names the pane, and the title is only read aloud. */
  readonly titleQuiet?: boolean;
  /** Shown after the title in the header, such as a link to the parent channel or a message number. */
  readonly subtitle?: ReactNode;
  /** Shown on the right before the maximize and close buttons. */
  readonly headerExtra?: ReactNode;
  /** Secondary actions, including those that only move into More on a phone. */
  readonly moreTrigger?: Ref<HTMLButtonElement> | undefined;
  readonly more?: readonly MenuAction[] | undefined;
  /** For narrow screens when closing the pane navigates to a fragment URL (such as a thread returning to its channel). */
  readonly backHref?: string | undefined;
  readonly backLabel: string;
  readonly maximized: boolean;
  readonly maximizeLabel: string;
  readonly restoreLabel: string;
  readonly closeLabel: string;
  onToggleMaximize(): void;
  onClose(): void;
  readonly children: ReactNode;
  readonly className?: string;
}

/** On a phone, the 28px header buttons answer a 44px square of touch around them; `max-sm:gap-4` keeps the squares apart. */
const PHONE_TAP = "relative max-sm:after:absolute max-sm:after:-inset-2";

/** Panels share the chosen desktop layout and width. Maximizing is temporary. */
export function SidePane({
  ariaLabel,
  title,
  titleQuiet = false,
  subtitle,
  headerExtra,
  more,
  moreTrigger,
  backHref,
  backLabel,
  maximized,
  maximizeLabel,
  restoreLabel,
  closeLabel,
  onToggleMaximize,
  onClose,
  children,
  className = "",
}: SidePaneProps) {
  const { docked, setDocked } = usePane();
  const customWidth = useSyncExternalStore(sidePaneWidthStore.subscribe, sidePaneWidthStore.get);
  const paneRef = useRef<HTMLElement>(null);
  const [containerWidth, setContainerWidth] = useState(0);

  useEscapeLayer(true, onClose);

  const measureContainer = useCallback(() => {
    const parent = paneRef.current?.parentElement;
    if (parent !== null && parent !== undefined) {
      setContainerWidth(parent.clientWidth);
    }
  }, []);

  useLayoutEffect(measureContainer, [measureContainer]);

  useEffect(() => {
    const parent = paneRef.current?.parentElement;
    if (parent === null || parent === undefined || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setContainerWidth(parent.clientWidth));
    observer.observe(parent);
    return () => observer.disconnect();
  }, []);

  const maxWidth = maximized ? maxSidePaneWidth(containerWidth) : maxDockedSidePaneWidth(containerWidth);
  const effectiveWidth = resolveSidePaneWidth({ docked, customWidth, maximized, containerWidth });

  const liveContainerWidth = (): number => paneRef.current?.parentElement?.clientWidth ?? containerWidth;

  const customStyle: CSSProperties | undefined =
    !maximized && customWidth !== undefined
      ? ({ "--side-pane-width": `${effectiveWidth}px` } as CSSProperties)
      : undefined;

  return (
    <section
      ref={paneRef}
      tabIndex={-1}
      data-side-pane={maximized ? "maximized" : docked ? "docked" : "floating"}
      aria-label={ariaLabel}
      style={customStyle}
      className={`@container/pane ${sidePaneSectionClass({ docked, maximized, hasCustomWidth: customWidth !== undefined })} ${className}`}
    >
      <ResizeHandle
        label="Resize side panel"
        grows="left"
        value={effectiveWidth}
        min={MIN_SIDE_PANE_WIDTH}
        max={maxWidth}
        step={SIDE_PANE_KEY_STEP}
        measure={() => paneRef.current?.getBoundingClientRect().width ?? effectiveWidth}
        // Resizing a maximized panel restores it at the new width, once per drag.
        onStart={() => {
          if (maximized) onToggleMaximize();
        }}
        onResize={(width) => sidePaneWidthStore.set(clampSidePaneWidth(width, liveContainerWidth()))}
        onReset={() => {
          sidePaneWidthStore.reset();
          if (maximized) onToggleMaximize();
        }}
        className="absolute inset-y-0 -left-1.5 max-lg:hidden"
      />
      <header ref={topBar} className={`${HEADER} max-sm:flex-nowrap @max-md/pane:gap-x-1 @max-md/pane:px-2`}>
        {backHref !== undefined ? (
          <BackLink href={backHref} label={backLabel} until="lg" className={PHONE_TAP} onClick={(event) => {
            if (!isPlainLeftClick(event)) return;
            event.preventDefault();
            onClose();
          }} />
        ) : (
          <button type="button" aria-label={backLabel} className={`${ICON_BUTTON} ${PHONE_TAP} -ml-1.5 lg:hidden`} onClick={onClose}>
            <Icon name="back" />
          </button>
        )}
        <h2 className={`min-w-0 truncate ${TASK_REF_PATTERN.test(title) || DOC_REF_PATTERN.test(title) ? PAGE_REF : PAGE_TITLE} ${titleQuiet ? "lg:sr-only" : ""}`}>{title}</h2>
        {subtitle}
        <div className="ml-auto flex shrink-0 items-center gap-1 max-sm:gap-4">
          {headerExtra}
          {more !== undefined && <MoreMenu triggerRef={moreTrigger} label={`More for ${title}`} actions={more} align="end" triggerClassName={PHONE_TAP} />}
          {!maximized && (
            <button
              type="button"
              className={`${ICON_TOGGLE_BUTTON} max-lg:hidden`}
              aria-label={docked ? "Float over page" : "Show side by side"}
              title={docked ? "Float over page" : "Show side by side"}
              aria-pressed={docked}
              onClick={() => setDocked(!docked)}
            >
              <Icon name="sidebar" />
            </button>
          )}
          <button
            type="button"
            className={`${ICON_BUTTON} max-lg:hidden`}
            aria-label={maximized ? restoreLabel : maximizeLabel}
            aria-pressed={maximized}
            title={maximized ? restoreLabel : maximizeLabel}
            onClick={onToggleMaximize}
          >
            <Icon name={maximized ? "collapse" : "expand"} />
          </button>
          <button type="button" className={`${ICON_BUTTON} ${PHONE_TAP}`} aria-label={closeLabel} title={closeLabel} onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
        <SkyStrip />
      </header>
      <InsidePane value={true}>{children}</InsidePane>
    </section>
  );
}
