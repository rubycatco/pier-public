/**
 * Doc folders in the page (D-42 §6): the tree beside `#/docs`, the breadcrumb that leads back into it, the
 * row that moves a Doc, and the field that names a folder, suggesting the folders Docs are already in.
 */
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type Ref,
} from "react";

import type { DocDto } from "@pier/shared/protocol";

import {
  checkDocFolderInput,
  docFolderCrumbs,
  openDocFolders,
  type DocFolderNode,
  type DocFolderSelection,
  type DocFolderTree,
} from "../docs/docsIndex.ts";
import { hashForDocs, type DocsStatusTab } from "../routes.ts";
import { ALERT, FIELD, Icon, PRIMARY_BUTTON, QUIET_BUTTON } from "./bits.tsx";
import { SuggestInput } from "./kit.tsx";
import { messageOf } from "./session.ts";

const CRUMB_LINK =
  "min-w-0 truncate rounded-sm text-ink-600 transition-colors hover:text-ink-950 hover:underline dark:text-ink-300 dark:hover:text-white";

/**
 * `All Docs › pier › release`, each part leading to that folder in `#/docs` on the given status tab;
 * `null` is the Docs with no folder.
 */
export function DocFolderBreadcrumb({
  folder,
  status,
  rootLabel = "All Docs",
  current = false,
  className = "",
}: {
  readonly folder: string | null;
  readonly status?: DocsStatusTab | undefined;
  readonly rootLabel?: string;
  /** The last part is the place shown, not a link away from it. */
  readonly current?: boolean;
  readonly className?: string;
}) {
  const crumbs =
    folder === null
      ? [{ name: "Unfiled", path: null }]
      : docFolderCrumbs(folder);
  return (
    <nav aria-label="Folder" className={`min-w-0 ${className}`}>
      <ol className="flex min-w-0 flex-wrap items-center gap-x-1 gap-y-0.5 text-xs">
        <li className="inline-flex min-w-0 items-center gap-1">
          <Icon
            name="folder"
            className="size-3.5 text-ink-400 dark:text-ink-500"
          />
          <a href={hashForDocs({ status })} className={CRUMB_LINK}>
            {rootLabel}
          </a>
        </li>
        {crumbs.map((crumb, index) => {
          const last = index === crumbs.length - 1;
          return (
            <li
              key={crumb.path ?? "unfiled"}
              className="inline-flex min-w-0 items-center gap-1"
            >
              <span
                aria-hidden="true"
                className="text-ink-300 dark:text-ink-600"
              >
                ›
              </span>
              {last && current ? (
                <span
                  aria-current="page"
                  className="min-w-0 truncate font-medium text-ink-900 dark:text-ink-100"
                >
                  {crumb.name}
                </span>
              ) : (
                <a
                  href={hashForDocs({ folder: crumb.path, status })}
                  className={`${CRUMB_LINK} ${last ? "font-medium text-ink-800 dark:text-ink-200" : ""}`}
                >
                  {crumb.name}
                </a>
              )}
            </li>
          );
        })}
      </ol>
    </nav>
  );
}

/** Names a Doc's folder; says beneath it what is stored, or why it cannot be. Empty is no folder. */
export function DocFolderField({
  value,
  onChange,
  folders,
  label,
  placeholder = "Folder (optional), e.g. pier/release",
  disabled = false,
  className = "",
  inputClassName = "",
  inputRef,
  onKeyDown,
}: {
  readonly value: string;
  onChange(value: string): void;
  readonly folders: readonly string[];
  readonly label: string;
  readonly placeholder?: string;
  readonly disabled?: boolean;
  readonly className?: string;
  readonly inputClassName?: string;
  readonly inputRef?: Ref<HTMLInputElement> | undefined;
  readonly onKeyDown?:
    ((event: KeyboardEvent<HTMLInputElement>) => void) | undefined;
}) {
  const check = checkDocFolderInput(value);
  return (
    <div className={`min-w-0 ${className}`}>
      <SuggestInput
        label={label}
        value={value}
        onChange={onChange}
        suggestions={folders}
        placeholder={placeholder}
        disabled={disabled}
        className={`w-full ${inputClassName}`}
        inputRef={inputRef}
        onKeyDown={onKeyDown}
      />
      {!check.ok ? (
        <p role="alert" className="mt-1 text-xs text-red-700 dark:text-red-400">
          {check.reason}
        </p>
      ) : (
        check.savedAs !== undefined && (
          <p className="mt-1 text-xs text-ink-500 dark:text-ink-400">
            Saved as <span className="font-mono">{check.savedAs}</span>
          </p>
        )
      )}
    </div>
  );
}

/** The Doc's folder as a breadcrumb back into `#/docs`, and a field in its place to move the Doc. */
export function DocFolderRow({
  info,
  folders,
  onMove,
}: {
  readonly info: DocDto;
  readonly folders: readonly string[];
  onMove(folder: string | null): Promise<void>;
}) {
  const folder = info.folder ?? null;
  const [moving, setMoving] = useState(false);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const moveButtonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const check = checkDocFolderInput(draft);

  useEffect(() => {
    if (moving) inputRef.current?.focus({ preventScroll: true });
  }, [moving]);

  const stop = (): void => {
    setMoving(false);
    setProblem(undefined);
    requestAnimationFrame(() =>
      moveButtonRef.current?.focus({ preventScroll: true }),
    );
  };
  const save = (event?: FormEvent): void => {
    event?.preventDefault();
    if (busy || !check.ok) return;
    if (check.folder === folder) {
      stop();
      return;
    }
    setBusy(true);
    setProblem(undefined);
    onMove(check.folder).then(
      () => {
        setBusy(false);
        stop();
      },
      (failure: unknown) => {
        setBusy(false);
        setProblem(messageOf(failure));
      },
    );
  };

  if (moving) {
    return (
      <form
        onSubmit={save}
        aria-label={`Move ${info.ref} to a folder`}
        className="mb-3 flex flex-wrap items-start gap-2"
      >
        <DocFolderField
          label={`Folder of ${info.ref}`}
          placeholder="Folder, e.g. pier/release (empty: Unfiled)"
          value={draft}
          onChange={setDraft}
          folders={folders}
          disabled={busy}
          className="min-w-52 flex-1 basis-60"
          inputClassName={`${FIELD} py-1 text-sm`}
          inputRef={inputRef}
          onKeyDown={(event) => {
            if (
              event.key !== "Escape" ||
              event.currentTarget.getAttribute("aria-expanded") === "true"
            )
              return;
            event.preventDefault();
            event.stopPropagation();
            stop();
          }}
        />
        <button
          type="submit"
          className={`${PRIMARY_BUTTON} py-1 text-xs`}
          disabled={busy || !check.ok}
        >
          {busy ? "Moving…" : "Move"}
        </button>
        <button
          type="button"
          className={`${QUIET_BUTTON} py-1 text-xs`}
          disabled={busy}
          onClick={stop}
        >
          Cancel
        </button>
        {problem !== undefined && (
          <p role="alert" className={`${ALERT} basis-full`}>
            {problem}
          </p>
        )}
      </form>
    );
  }

  return (
    <div className="mb-2 flex min-w-0 items-center gap-1.5">
      <DocFolderBreadcrumb
        folder={folder}
        status={info.status === "archived" ? "archived" : undefined}
        rootLabel="Docs"
      />
      <button
        ref={moveButtonRef}
        type="button"
        aria-label={`Move ${info.ref} to another folder`}
        className={`${QUIET_BUTTON} shrink-0 px-1.5 py-0.5 text-xs`}
        onClick={() => {
          setDraft(folder ?? "");
          setMoving(true);
        }}
      >
        Move
      </button>
    </div>
  );
}

const FOLDERS_HIDDEN_KEY = "pier.docs.foldersHidden";

export function readFoldersHidden(): boolean {
  try {
    return localStorage.getItem(FOLDERS_HIDDEN_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeFoldersHidden(hidden: boolean): void {
  try {
    if (hidden) localStorage.setItem(FOLDERS_HIDDEN_KEY, "1");
    else localStorage.removeItem(FOLDERS_HIDDEN_KEY);
  } catch {
    // Private mode: the choice lasts as long as the page.
  }
}

const TREE_ROW =
  "flex min-h-7 w-full min-w-0 items-center gap-1 rounded-md pr-2 text-left text-[13px] transition-colors";

function treeRowTone(selected: boolean): string {
  return selected
    ? "bg-ink-200/70 font-medium text-ink-950 dark:bg-ink-800 dark:text-white"
    : "text-ink-700 hover:bg-ink-100 hover:text-ink-950 dark:text-ink-300 dark:hover:bg-ink-800/60 dark:hover:text-white";
}

function TreeCount({ count }: { readonly count: number }) {
  return (
    <span className="ml-auto shrink-0 pl-2 font-mono text-[11px] text-ink-400 tabular-nums dark:text-ink-500">
      {count}
    </span>
  );
}

function DocFolderTreeNode({
  node,
  depth,
  selection,
  status,
  expanded,
  onToggle,
}: {
  readonly node: DocFolderNode;
  readonly depth: number;
  readonly selection: DocFolderSelection;
  readonly status: DocsStatusTab;
  readonly expanded: ReadonlySet<string>;
  onToggle(path: string): void;
}) {
  const hasChildren = node.children.length > 0;
  const open = hasChildren && expanded.has(node.path);
  const selected = selection === node.path;
  return (
    <li>
      <div
        className={`${TREE_ROW} ${treeRowTone(selected)}`}
        style={{ paddingLeft: `${depth * 0.75}rem` }}
      >
        {hasChildren ? (
          <button
            type="button"
            aria-label={open ? `Collapse ${node.path}` : `Expand ${node.path}`}
            aria-expanded={open}
            onClick={() => onToggle(node.path)}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded-sm text-ink-400 hover:text-ink-800 dark:text-ink-500 dark:hover:text-ink-100"
          >
            <Icon
              name="chevronDown"
              className={`size-3.5 transition-transform ${open ? "" : "-rotate-90"}`}
            />
          </button>
        ) : (
          <span aria-hidden="true" className="size-5 shrink-0" />
        )}
        <a
          href={hashForDocs({ folder: node.path, status })}
          aria-current={selected ? "page" : undefined}
          className="flex min-w-0 flex-1 items-center gap-1.5 py-1"
        >
          <Icon
            name="folder"
            className="size-3.5 text-ink-400 dark:text-ink-500"
          />
          <span className="min-w-0 truncate">{node.name}</span>
          <TreeCount count={node.count} />
        </a>
      </div>
      {open && (
        <ul>
          {node.children.map((child) => (
            <DocFolderTreeNode
              key={child.path}
              node={child}
              depth={depth + 1}
              selection={selection}
              status={status}
              expanded={expanded}
              onToggle={onToggle}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

/** The folders beside the list, on wide screens: All Docs, each folder with what is in and under it, and Unfiled. */
export function DocFolderTreeNav({
  tree,
  selection,
  status,
  onHide,
}: {
  readonly tree: DocFolderTree;
  readonly selection: DocFolderSelection;
  readonly status: DocsStatusTab;
  onHide(): void;
}) {
  // Folders the reader opened (true) or closed (false); the rest follow the selection.
  const [turned, setTurned] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const effectiveExpanded = useMemo(
    () => openDocFolders(turned, selection),
    [selection, turned],
  );
  const toggle = useCallback(
    (path: string) =>
      setTurned((current) =>
        new Map(current).set(path, !effectiveExpanded.has(path)),
      ),
    [effectiveExpanded],
  );
  return (
    <nav aria-label="Doc folders" className="space-y-1">
      <div className="flex items-center justify-between px-1">
        <h2 className="text-xs font-semibold tracking-wide text-ink-500 select-none dark:text-ink-400">
          Folders
        </h2>
        <button
          type="button"
          onClick={onHide}
          className={`${QUIET_BUTTON} px-1.5 py-0.5 text-xs`}
        >
          Hide
        </button>
      </div>
      <ul className="space-y-px">
        <li>
          <a
            href={hashForDocs({ status })}
            aria-current={selection === undefined ? "page" : undefined}
            className={`${TREE_ROW} gap-1.5 py-1 pl-1.5 ${treeRowTone(selection === undefined)}`}
          >
            <Icon
              name="docs"
              className="size-3.5 text-ink-400 dark:text-ink-500"
            />
            <span className="min-w-0 truncate">All Docs</span>
            <TreeCount count={tree.total} />
          </a>
        </li>
        {tree.nodes.map((node) => (
          <DocFolderTreeNode
            key={node.path}
            node={node}
            depth={0}
            selection={selection}
            status={status}
            expanded={effectiveExpanded}
            onToggle={toggle}
          />
        ))}
        {(tree.unfiled > 0 || selection === null) && (
          <li>
            <a
              href={hashForDocs({ folder: null, status })}
              aria-current={selection === null ? "page" : undefined}
              className={`${TREE_ROW} gap-1.5 py-1 pl-1.5 italic ${treeRowTone(selection === null)}`}
            >
              <span aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="min-w-0 truncate">Unfiled</span>
              <TreeCount count={tree.unfiled} />
            </a>
          </li>
        )}
      </ul>
    </nav>
  );
}
