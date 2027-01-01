/**
 * The row of the card of a settled review or call of models in a conversation (T-1231). The card itself (`PanelCard.tsx`) loads
 * only where one is shown; until it arrives, and if it cannot, the row says the card's one-line summary.
 */

import type { ReactNode, Ref } from "react";

import type { MessageDto, PanelConclusionDto } from "@pier/shared/protocol";
import { MESSAGE_ROW } from "@pier/design/bits";
import { PierMark } from "@pier/design/brand";

import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { MessageTime } from "./MessageBody.tsx";

const LazyPanelCard = createLazyComponent(async () => (await import("./PanelCard.tsx")).PanelCard);

export function PanelRow({
  message,
  panel,
  menu,
  anchor,
  onResize,
}: {
  readonly message: MessageDto;
  readonly panel: PanelConclusionDto;
  readonly menu: ReactNode;
  readonly anchor: Ref<HTMLLIElement>;
  /** The list's `onUserBodyResize`: a fold the reader opened or closed keeps their place instead of following the end. */
  readonly onResize: () => void;
}) {
  return (
    <li ref={anchor} data-conv-seq={message.conv_seq} data-panel-row={panel.kind} className={`group ${MESSAGE_ROW.row} px-3 py-1.5 sm:px-4`}>
      {/* A phone gives the card the gutter's width: the mark moves into the line above it. */}
      <span aria-hidden="true" className={`${MESSAGE_ROW.mark} pt-0.5 max-sm:hidden`}>
        <PierMark className="size-4 opacity-70" />
      </span>
      <div className={MESSAGE_ROW.words}>
        <p className="flex min-h-6 items-center gap-2 text-xs text-ink-500 dark:text-ink-400">
          <PierMark className="size-3.5 opacity-70 sm:hidden" />
          <span className="font-medium">Pier server</span>
          <MessageTime at={message.created_at} />
          <span className="ml-auto flex shrink-0 items-center">{menu}</span>
        </p>
        <LazySlot resetKey={message.id} fallback={<p className="text-sm break-words text-ink-700 dark:text-ink-200">{panel.summary}</p>}>
          <LazyPanelCard panel={panel} onResize={onResize} />
        </LazySlot>
      </div>
    </li>
  );
}
