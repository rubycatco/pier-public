import { useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";

import {
  estimateTokens,
  MEMORY_INDEX_FILE,
  MEMORY_TOKEN_LIMIT,
  type MemoryCommitDto,
  type MemoryFileDto,
} from "@pier/shared/protocol";

import { exactCount } from "../agents/agentDetails.ts";
import {
  classifyDiffLine,
  describeMemoryBudget,
  formatMemoryBytes,
  isMarkdownMemoryPath,
  MEMORY_VIEWS,
  partitionMemoryFiles,
  splitCommitMessage,
  type DiffLineKind,
  type MemoryBudgetTone,
  type MemoryView,
} from "../agents/agentMemory.ts";
import { Markdown } from "../messages/Markdown.tsx";
import { Segmented } from "./AgentUsage.tsx";
import { formatTime, Icon, OUTLINE_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { messageOf, useAgentMemory, useAgentMemoryCommit, useAgentMemoryFile, useAgentMemoryLog } from "./session.ts";

const NOTE = "text-xs text-ink-500 dark:text-ink-400";
const SOURCE_PRE =
  "mt-2 max-w-full overflow-x-auto rounded-lg border border-ink-200 bg-ink-50 p-3 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words dark:border-ink-800 dark:bg-ink-950/70";

const BUDGET_BAR: Readonly<Record<MemoryBudgetTone, string>> = {
  signal: "bg-signal-500",
  amber: "bg-amber-500",
  rose: "bg-rose-500",
};

const DIFF_TONE: Readonly<Record<DiffLineKind, string>> = {
  meta: "text-ink-500 dark:text-ink-400",
  hunk: "bg-sky-50/70 text-sky-800 dark:bg-sky-950/35 dark:text-sky-300",
  add: "bg-emerald-50 text-emerald-900 dark:bg-emerald-950/45 dark:text-emerald-200",
  remove: "bg-rose-50 text-rose-900 dark:bg-rose-950/45 dark:text-rose-200",
  context: "",
};

const short = (sha: string): string => sha.slice(0, 7);

/**
 * The `Memory` tab of Agent Details: the latest commit on `main` of the agent's memory repository,
 * with sub-navigation between `MEMORY.md` (and its 4,000-token session budget), files under `notes/`
 * and `skills/`, and the commit history with unified diffs. Visible only to workspace owners and human admins.
 */
export function AgentMemory({ handle }: { readonly handle: string }) {
  const tree = useAgentMemory(handle, true);
  const queries = useQueryClient();
  const reload = () => void queries.invalidateQueries({ queryKey: ["memory", handle, "tree"] });

  return (
    <section className="px-4 py-4" aria-label="Memory">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-sm font-semibold">Memory</h2>
        <button
          type="button"
          className={`${OUTLINE_BUTTON} px-2.5 py-0.5 text-xs`}
          onClick={reload}
          disabled={tree.isFetching}
        >
          {tree.isFetching ? "Reading…" : "Reload"}
        </button>
      </div>
      <p className={`mt-1 leading-relaxed ${NOTE}`}>
        May include summaries from private channels and direct messages.
      </p>

      {tree.data === undefined ? (
        <p className={`mt-3 text-sm text-ink-500`}>{tree.error === null ? "Loading…" : messageOf(tree.error)}</p>
      ) : tree.data.rev === null || tree.data.commit === null ? (
        <p className={`mt-3 rounded-lg border border-dashed border-ink-200 px-3.5 py-5 text-center text-sm text-ink-500 dark:border-ink-800 dark:text-ink-400`}>
          It has recorded nothing in its memory repository yet.
        </p>
      ) : (
        <Contents handle={handle} rev={tree.data.rev} commit={tree.data.commit} files={tree.data.files} />
      )}
    </section>
  );
}

function Contents({
  handle,
  rev,
  commit,
  files,
}: {
  readonly handle: string;
  readonly rev: string;
  readonly commit: MemoryCommitDto;
  readonly files: readonly MemoryFileDto[];
}) {
  const { index, others } = useMemo(() => partitionMemoryFiles(files), [files]);
  const [view, setView] = useState<MemoryView>(() => (index === undefined && others.length > 0 ? "files" : "index"));

  const viewLabels = useMemo<Readonly<Record<MemoryView, string>>>(
    () => ({
      index: MEMORY_INDEX_FILE,
      files: others.length > 0 ? `Files (${others.length})` : "Files",
      history: "History",
    }),
    [others.length],
  );

  return (
    <>
      <div className="mt-2.5 rounded-lg border border-ink-200 bg-white px-3 py-2 text-xs dark:border-ink-800 dark:bg-ink-950/60">
        <p className="break-words text-ink-700 dark:text-ink-300">
          Latest commit <code className="font-mono font-medium text-ink-900 dark:text-ink-100">{short(rev)}</code> ·{" "}
          {formatTime(commit.at)} by <span className="font-medium">{commit.author}</span>
        </p>
        <p className={`mt-0.5 ${NOTE}`}>What an open session of the agent has seen may be older.</p>
      </div>

      <div className="mt-3">
        <Segmented label="Memory view" options={MEMORY_VIEWS} labels={viewLabels} value={view} onChange={setView} />
      </div>

      {view === "index" ? (
        index === undefined ? (
          <div className="mt-3 rounded-lg border border-dashed border-ink-200 px-3.5 py-5 text-center dark:border-ink-800">
            <p className="text-sm text-ink-500 dark:text-ink-400">There is no {MEMORY_INDEX_FILE} yet.</p>
            {others.length > 0 && (
              <button type="button" onClick={() => setView("files")} className={`${OUTLINE_BUTTON} mt-2.5 px-2.5 py-1 text-xs`}>
                Browse {others.length} {others.length === 1 ? "file" : "files"}
              </button>
            )}
          </div>
        ) : (
          <MemoryIndex handle={handle} rev={rev} file={index} />
        )
      ) : view === "files" ? (
        <MemoryFilesList handle={handle} rev={rev} files={others} />
      ) : (
        <Commits handle={handle} rev={rev} />
      )}
    </>
  );
}

function MemoryIndex({
  handle,
  rev,
  file,
}: {
  readonly handle: string;
  readonly rev: string;
  readonly file: MemoryFileDto;
}) {
  const [raw, setRaw] = useState(false);
  const content = useAgentMemoryFile(handle, rev, file.path);
  const text = content.data?.content ?? null;
  const budget = text === null ? null : describeMemoryBudget(estimateTokens(text), MEMORY_TOKEN_LIMIT);

  return (
    <div className="mt-3">
      <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <span className="font-mono text-[13px] font-medium">{MEMORY_INDEX_FILE}</span>
          <span className={`${NOTE} tabular-nums`}>
            {formatMemoryBytes(file.bytes)}
            {budget !== null && (
              <>
                {" · "}~{exactCount(budget.tokens)} / {exactCount(budget.limit)} tokens
              </>
            )}
          </span>
        </div>
        {text !== null && (
          <button
            type="button"
            aria-pressed={raw}
            onClick={() => setRaw((now) => !now)}
            className={`${QUIET_BUTTON} -my-1 px-2 py-0.5 text-xs`}
          >
            {raw ? "Rendered" : "Source"}
          </button>
        )}
      </div>

      {budget !== null && (
        <div
          className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-ink-100 dark:bg-ink-800"
          role="meter"
          aria-label="Share of the memory limit"
          aria-valuemin={0}
          aria-valuemax={budget.limit}
          aria-valuenow={budget.tokens}
          title={`Estimated as the daemon does. Past ${exactCount(budget.limit)}, sessions are shown only the start of it and the agent is reminded to tidy it.`}
        >
          <div className={`h-full transition-[width] ${BUDGET_BAR[budget.tone]}`} style={{ width: `${budget.barPercent}%` }} />
        </div>
      )}
      {budget?.overLimit === true && (
        <p className="mt-1.5 text-xs font-medium text-rose-700 dark:text-rose-300">
          Past the {exactCount(budget.limit)}-token limit: new sessions are shown only the start of {MEMORY_INDEX_FILE}.
        </p>
      )}

      {content.data === undefined ? (
        <p className={`mt-3 ${NOTE}`}>{content.error === null ? "Loading…" : messageOf(content.error)}</p>
      ) : text === null ? (
        <p className={`mt-3 ${NOTE}`}>It is not text.</p>
      ) : raw ? (
        <pre className={SOURCE_PRE}>{text}</pre>
      ) : (
        <div className="mt-2.5 rounded-lg border border-ink-200 bg-white px-3.5 py-3 text-sm dark:border-ink-800 dark:bg-ink-950/60">
          <Markdown text={text} breaks={false} />
        </div>
      )}
      {content.data?.truncated === true && <p className={`mt-1 ${NOTE}`}>Only the start of the file is shown.</p>}
    </div>
  );
}

function MemoryFilesList({
  handle,
  rev,
  files,
}: {
  readonly handle: string;
  readonly rev: string;
  readonly files: readonly MemoryFileDto[];
}) {
  if (files.length === 0) {
    return (
      <p className="mt-3 rounded-lg border border-dashed border-ink-200 px-3.5 py-5 text-center text-sm text-ink-500 dark:border-ink-800 dark:text-ink-400">
        Nothing under <code className="font-mono text-xs">notes/</code> or <code className="font-mono text-xs">skills/</code>.
      </p>
    );
  }
  return (
    <ul className="mt-3 space-y-2">
      {files.map((file) => (
        <FileRow key={file.path} handle={handle} rev={rev} file={file} defaultOpen={files.length === 1} />
      ))}
    </ul>
  );
}

function FileRow({
  handle,
  rev,
  file,
  defaultOpen,
}: {
  readonly handle: string;
  readonly rev: string;
  readonly file: MemoryFileDto;
  readonly defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const isMarkdown = isMarkdownMemoryPath(file.path);
  const [raw, setRaw] = useState(false);

  return (
    <li className="overflow-hidden rounded-lg border border-ink-200 bg-white dark:border-ink-800 dark:bg-ink-950/60">
      <div className="flex min-w-0 items-center gap-1 pr-2">
        <button
          type="button"
          className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2.5 pointer-coarse:min-h-11 text-left text-sm transition-colors hover:bg-ink-50 dark:hover:bg-ink-900/60"
          aria-expanded={open}
          onClick={() => setOpen((now) => !now)}
        >
          <Icon
            name="chevronDown"
            className={`size-3.5 shrink-0 text-ink-400 transition-transform duration-150 dark:text-ink-500 ${
              open ? "" : "-rotate-90"
            }`}
          />
          <span className="min-w-0 flex-1 font-mono text-[13px] font-medium break-all">{file.path}</span>
          <span className={`${NOTE} shrink-0 tabular-nums`}>{formatMemoryBytes(file.bytes)}</span>
        </button>
        {open && isMarkdown && (
          <button
            type="button"
            aria-pressed={raw}
            onClick={() => setRaw((now) => !now)}
            className={`${QUIET_BUTTON} shrink-0 px-2 py-0.5 text-xs`}
          >
            {raw ? "Rendered" : "Source"}
          </button>
        )}
      </div>
      {open && <FileContent handle={handle} rev={rev} path={file.path} renderMarkdown={isMarkdown && !raw} />}
    </li>
  );
}

function FileContent({
  handle,
  rev,
  path,
  renderMarkdown,
}: {
  readonly handle: string;
  readonly rev: string;
  readonly path: string;
  readonly renderMarkdown: boolean;
}) {
  const content = useAgentMemoryFile(handle, rev, path);
  if (content.data === undefined) {
    return (
      <p className={`border-t border-ink-100 px-3 py-2.5 ${NOTE} dark:border-ink-800/80`}>
        {content.error === null ? "Loading…" : messageOf(content.error)}
      </p>
    );
  }
  if (content.data.content === null) {
    return <p className={`border-t border-ink-100 px-3 py-2.5 ${NOTE} dark:border-ink-800/80`}>It is not text.</p>;
  }
  return (
    <div className="border-t border-ink-100 px-3.5 py-3 dark:border-ink-800/80">
      {renderMarkdown ? (
        <div className="text-sm">
          <Markdown text={content.data.content} breaks={false} />
        </div>
      ) : (
        <pre className="max-w-full overflow-x-auto font-mono text-xs leading-relaxed whitespace-pre-wrap break-words text-ink-800 dark:text-ink-200">
          {content.data.content}
        </pre>
      )}
      {content.data.truncated && <p className={`mt-2 ${NOTE}`}>Only the start of the file is shown.</p>}
    </div>
  );
}

function Commits({ handle, rev }: { readonly handle: string; readonly rev: string }) {
  const log = useAgentMemoryLog(handle, rev);
  if (log.data === undefined) {
    return <p className={`mt-3 ${NOTE}`}>{log.error === null ? "Loading…" : messageOf(log.error)}</p>;
  }
  if (log.data.commits.length === 0) {
    return <p className={`mt-3 ${NOTE}`}>No commits recorded yet.</p>;
  }
  return (
    <ul className="mt-3 divide-y divide-ink-100 overflow-hidden rounded-lg border border-ink-200 bg-white dark:divide-ink-800 dark:border-ink-800 dark:bg-ink-950/60">
      {log.data.commits.map((commit) => (
        <CommitRow key={commit.sha} handle={handle} commit={commit} />
      ))}
    </ul>
  );
}

function CommitRow({ handle, commit }: { readonly handle: string; readonly commit: MemoryCommitDto }) {
  const [open, setOpen] = useState(false);
  const { subject, body } = useMemo(() => splitCommitMessage(commit.message), [commit.message]);

  return (
    <li>
      <button
        type="button"
        className="flex w-full items-start gap-2 px-3 py-2.5 pointer-coarse:min-h-11 text-left text-sm transition-colors hover:bg-ink-50 dark:hover:bg-ink-900/60"
        aria-expanded={open}
        onClick={() => setOpen((now) => !now)}
      >
        <Icon
          name="chevronDown"
          className={`mt-1 size-3.5 shrink-0 text-ink-400 transition-transform duration-150 dark:text-ink-500 ${
            open ? "" : "-rotate-90"
          }`}
        />
        <span className="min-w-0 flex-1">
          <span className="block font-medium break-words text-ink-900 dark:text-ink-100">{subject}</span>
          <span className={`mt-0.5 block break-words ${NOTE}`}>
            {formatTime(commit.at)} · {commit.author} · <code className="font-mono">{short(commit.sha)}</code>
          </span>
        </span>
      </button>
      {open && (
        <div className="border-t border-ink-100 bg-ink-50/50 px-3 py-2.5 dark:border-ink-800/80 dark:bg-ink-900/40">
          {body !== null && (
            <p className="mb-2 text-xs leading-relaxed break-words whitespace-pre-wrap text-ink-600 dark:text-ink-300">
              {body}
            </p>
          )}
          <CommitDiff handle={handle} sha={commit.sha} />
        </div>
      )}
    </li>
  );
}

function CommitDiff({ handle, sha }: { readonly handle: string; readonly sha: string }) {
  const diff = useAgentMemoryCommit(handle, sha);
  if (diff.data === undefined) {
    return <p className={NOTE}>{diff.error === null ? "Loading…" : messageOf(diff.error)}</p>;
  }
  return (
    <>
      <pre className="max-w-full overflow-x-auto rounded-md border border-ink-200 bg-white p-2 font-mono text-xs leading-relaxed whitespace-pre-wrap break-words dark:border-ink-800 dark:bg-ink-950">
        {diff.data.diff.split("\n").map((line, index) => (
          <span key={index} className={`block px-1 ${DIFF_TONE[classifyDiffLine(line)]}`}>
            {line === "" ? " " : line}
          </span>
        ))}
      </pre>
      {diff.data.truncated && <p className={`mt-1.5 ${NOTE}`}>Only the start of the diff is shown.</p>}
    </>
  );
}
