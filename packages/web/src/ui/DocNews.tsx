import { useQuery } from "@tanstack/react-query";
import { Fragment, useMemo } from "react";

import type { DocContentResponse } from "@pier/shared/protocol";
import { Icon, ICON_BUTTON_SM, INLINE_QUIET_BUTTON, Working } from "@pier/design/bits";

import { spanLabel } from "../docs/docChangeLine.ts";
import { changesLabel, type DocNews } from "../docs/docNews.ts";
import { diffDocVersions, docVersionQuery, type VersionOutline } from "../docs/docVersions.ts";
import { extractDocOutline } from "../docs/toc.ts";
import { useSession } from "./session.ts";
import { Who } from "./Who.tsx";

const ROW = "flex min-w-0 shrink-0 items-center gap-x-1.5 border-t border-hairline bg-paper px-4 py-1.5 text-xs text-ink-600 print:hidden dark:bg-ink-900 dark:text-ink-300";

/**
 * Under a Doc's text, in one line, who is editing it now and what others changed since the reader opened it (T-2149). It
 * stands below the text so that what is being read stays where it is when the line comes and goes.
 */
export function DocNewsLine({ current, outline, editors, news, onCompare, onDismiss }: {
  readonly current: DocContentResponse;
  readonly outline: VersionOutline;
  readonly editors: readonly string[];
  readonly news: DocNews | undefined;
  onCompare(from: number): void;
  onDismiss(): void;
}) {
  // One name is enough where those who changed it are those still at it.
  const same = news?.by !== undefined && news.by.length === editors.length && news.by.every((handle) => editors.includes(handle));
  return (
    <section aria-label="Changes to this Doc" data-doc-news className={`sticky bottom-0 z-20 mt-auto ${ROW}`}>
      {editors.length > 0 && <Editors handles={editors} />}
      {news !== undefined && (
        <>
          {editors.length > 0 && <span aria-hidden="true">·</span>}
          {!same && (
            <span className="min-w-0 truncate">
              {/* A sentence of its own when nobody is named, or it would read as said of who is editing. */}
              {news.by === undefined ? "Changed" : <><Names handles={news.by} /> changed</>}
            </span>
          )}
          <Compared current={current} outline={outline} news={news} onCompare={onCompare} />
          <button type="button" aria-label="Dismiss" title="Dismiss" className={`${ICON_BUTTON_SM} -my-1 -mr-1.5 ml-auto`} onClick={onDismiss}>
            <Icon name="close" className="size-3.5" />
          </button>
        </>
      )}
    </section>
  );
}

/** The same line above the buttons of the editor: only who else is editing, since what they save comes into the text itself. */
export function DocEditorsLine({ editors }: { readonly editors: readonly string[] }) {
  if (editors.length === 0) return null;
  return (
    <p data-doc-news className={ROW}>
      <Editors handles={editors} />
    </p>
  );
}

function Editors({ handles }: { readonly handles: readonly string[] }) {
  const are = handles.length === 1 ? "is" : "are";
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <Working label={`${handles.map((handle) => `@${handle}`).join(", ")} ${are} editing this Doc`} />
      <span className="min-w-0 truncate"><Names handles={handles} /> {are} editing</span>
    </span>
  );
}

/** `ruby`, `ruby and you`, `max, ruby and you`. */
function Names({ handles }: { readonly handles: readonly string[] }) {
  return handles.map((handle, index) => (
    <Fragment key={handle}>
      {index === 0 ? "" : index === handles.length - 1 ? " and " : ", "}
      {handle === "you" ? "you" : <Who handle={handle} className="font-medium text-ink-800 dark:text-ink-100" />}
    </Fragment>
  ));
}

/** `v4 → v5 · 12 changes`, which opens them. Only the signed-in owner may read earlier versions: anyone else gets the numbers. */
function Compared({ current, outline, news: { from, to }, onCompare }: {
  readonly current: DocContentResponse;
  readonly outline: VersionOutline;
  readonly news: DocNews;
  onCompare(from: number): void;
}) {
  const { api, me } = useSession();
  const owner = me.kind === "human" && me.role === "owner";
  const { data: before } = useQuery({ ...docVersionQuery(api, current.doc.ref, from), enabled: owner });
  // As `DocChanges` compares them, so that both say the same number.
  const changes = useMemo(
    () => (before === undefined ? undefined : diffDocVersions(before, extractDocOutline(before.content), current, outline).changes),
    [before, current, outline],
  );
  const label = <span className="whitespace-nowrap tabular-nums">{[spanLabel({ from, to }), ...(changes === undefined ? [] : [changesLabel(changes)])].join(" · ")}</span>;
  if (!owner) return label;
  return (
    <button type="button" title="See what changed" className={`${INLINE_QUIET_BUTTON} -my-0.5 -ml-1.5 shrink-0`} onClick={() => onCompare(from)}>
      {label}
      <Icon name="next" className="size-3 shrink-0" />
    </button>
  );
}
