import { useLayoutEffect, useRef, useState } from "react";

import { formatFileSize } from "../fileSize.ts";
import { oversize, type DraftFile } from "../messages/draftFiles.ts";
import { isPreviewableImageMime } from "../messages/imagePreview.ts";
import { ALERT_TEXT, Icon, INSET, METER_FILL, OUTLINE_BUTTON } from "./bits.tsx";
import { useAttachmentObjectUrl, useBlobUrl } from "./ImagePreview.tsx";

interface Actions {
  readonly disabled: boolean;
  readonly canUpload: boolean;
  readonly remove: (id: string) => void;
  readonly retry: (file: File, id: string) => void;
}

function Thumbnail({ item }: { readonly item: DraftFile }) {
  // Keep the selected file on screen when its upload completes. Remounted drafts fetch the saved attachment.
  const [source] = useState(() => item.state === "ready" ? undefined : item.file);
  const local = useBlobUrl(source);
  const path = item.state === "ready" && !source ? item.path : undefined;
  const { url, error } = useAttachmentObjectUrl(path, path !== undefined, true);
  const [failed, setFailed] = useState(false);
  if (failed || error) return <Icon name="docs" className="size-6" />;
  if (!local && !url) return <span className="text-xs">Loading…</span>;
  return <img src={local ?? url} alt="" onError={() => setFailed(true)} className="size-full object-cover object-top" />;
}

function DraftCard({ item, disabled, canUpload, remove, retry }: { readonly item: DraftFile } & Actions) {
  const tooLarge = oversize(item);
  const image = !tooLarge && (item.state === "ready" ? item.markdown.startsWith("![") : isPreviewableImageMime(item.file.type));
  const failed = item.state === "failed";
  const uploading = item.state === "uploading";
  const ref = useRef<HTMLLIElement>(null);
  useLayoutEffect(() => {
    const card = ref.current;
    const row = card?.parentElement;
    if (!row || !card) return;
    if (card.offsetLeft < row.scrollLeft) row.scrollLeft = card.offsetLeft - 6;
    else if (card.offsetLeft + card.offsetWidth + 6 > row.scrollLeft + row.clientWidth) {
      row.scrollLeft = card.offsetLeft + card.offsetWidth + 6 - row.clientWidth;
    }
  }, [failed]);

  return (
    <li
      ref={ref}
      data-upload-state={item.state}
      title={failed ? item.error : item.name}
      className={`relative shrink-0 text-xs ${image ? "w-[84px] sm:w-[90px]" : `${INSET} flex h-[54px] w-[148px] items-center gap-2 px-2 pr-4 sm:w-44`}`}
    >
      {image ? (
        <span className="grid h-[54px] place-items-center overflow-hidden rounded-md bg-ink-100 outline-1 -outline-offset-1 outline-ink-900/15 dark:bg-ink-800 dark:outline-white/20">
          <Thumbnail item={item} />
        </span>
      ) : (
        <Icon name="docs" className="size-6 text-ink-500 dark:text-ink-400" />
      )}
      <div className="min-w-0">
        <span className={`block truncate ${image ? "mt-1 font-medium" : "font-semibold"}`}>{item.name}</span>
        {!image && item.state === "ready" && <span className="text-ink-500 dark:text-ink-400">{formatFileSize(item.size)}</span>}
        {uploading && (
          <span
            role="progressbar"
            aria-label={`Uploading ${item.name}`}
            aria-valuenow={item.percent}
            className={image ? "absolute inset-x-0 top-0 grid h-[54px] place-items-center rounded-md bg-ink-950/65 font-semibold text-white" : "text-ink-700 dark:text-ink-200"}
          >
            {item.percent}%
            <span className={`absolute inset-x-1.5 bottom-1 h-[3px] overflow-hidden rounded-full ${image ? "bg-white/30" : "bg-ink-500/25"}`}>
              <span className={`block h-full rounded-full ${image ? "bg-white" : METER_FILL.normal}`} style={{ width: `${item.percent}%` }} />
            </span>
          </span>
        )}
        {failed && (tooLarge ? <span className={ALERT_TEXT}>Too large</span> : (
          // Low on a picture: the cross in the corner takes touches from around it too.
          <span className={image ? "absolute inset-x-0 top-0 flex h-[54px] items-end justify-center bg-ink-950/70 pb-1" : ""}>
            <button
              type="button"
              aria-label={`Retry ${item.name}`}
              disabled={!canUpload || disabled}
              onClick={() => retry(item.file, item.id)}
              className={OUTLINE_BUTTON}
            >
              <Icon name="retry" className="size-3.5" /> Retry
            </button>
          </span>
        ))}
      </div>
      <button
        type="button"
        aria-label={`Remove ${item.name}`}
        disabled={disabled}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => remove(item.id)}
        className="absolute -top-1 -right-1 grid size-5 place-items-center rounded-full bg-ink-900 text-white ring-2 ring-white after:absolute after:-inset-1.5 hover:bg-ink-700 disabled:opacity-60 dark:bg-ink-100 dark:text-ink-950 dark:ring-ink-950"
      >
        <Icon name="close" className="size-3.5" />
      </button>
    </li>
  );
}

export function DraftFiles({ files, ...actions }: { readonly files: readonly DraftFile[] } & Actions) {
  const failure = files.find((item) => item.state === "failed");
  return (
    <div className="min-w-0 basis-full">
      <ul aria-label="Attachments" className="relative flex gap-2.5 overflow-x-auto overscroll-x-contain px-1.5 pt-1.5 pb-0 [scrollbar-width:none]">
        {files.map((item) => <DraftCard key={item.id} item={item} {...actions} />)}
      </ul>
      {failure && (
        <p role="alert" className={`max-h-12 overflow-y-auto px-1.5 text-xs wrap-anywhere ${ALERT_TEXT}`}>
          {failure.name}: {failure.error} {oversize(failure) ? "Remove it to continue." : "Retry or remove it to continue."}
        </p>
      )}
    </div>
  );
}
