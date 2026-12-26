/**
 * Doc folders in the page (D-42 §6): the tree beside `#/docs`, the breadcrumb that leads back into it, the
 * dialog that moves a Doc, and the field that names a folder, suggesting the folders Docs are already in.
 */
import {
  useCallback,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type Ref,
  type RefObject,
} from "react";

import type { DocDto } from "@pier/shared/protocol";
import { ALERT, ALERT_TEXT, FIELD, Icon, PRIMARY_BUTTON, QUIET_BUTTON, GROUP_LABEL } from "@pier/design/bits";
import { ModalDialog } from "@pier/design/kit";
import { SuggestInput } from "@pier/design/kitSelect";

import {
  checkDocFolderInput,
  docFolderCrumbs,
  knownDocFolders,
  openDocFolders,
  type DocFolderNode,
  type DocFolderSelection,
  type DocFolderTree,
} from "../docs/docsIndex.ts";
import { hashForDocs, type DocsStatusTab } from "../routes.ts";
import { messageOf, useDocs } from "./session.ts";

const CRUMB_LINK =
  "min-w-0 truncate rounded-sm text-ink-600 transition-colors hover:text-ink-950 hover:underline dark:text-ink-300 dark:hover:text-white";

/**
 * `All Docs › pier › release`, each part leading to that folder in `#/docs` on the given status tab;
 * `null` is the Docs with no folder.
 */
export function DocFolderBreadcrumb({
  folder,
  status,
  home,
  rootLabel = "All Docs",
  current = false,
  className = "",
}: {
  readonly folder: string | null;
  readonly status?: DocsStatusTab | undefined;
  /** The channel the list is narrowed to (T-913), kept by every link. */
  readonly home?: string | undefined;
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
          <a href={hashForDocs({ status, home })} className={CRUMB_LINK}>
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
                  href={hashForDocs({ folder: crumb.path, status, home })}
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
      />
      {!check.ok ? (
        <p role="alert" className={`mt-1 text-xs ${ALERT_TEXT}`}>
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

/** Open the move form from anywhere in a long Doc without scrolling away from the current paragraph. */
export function MoveDocDialog({
  info,
  opener,
  onClose,
  onMove,
}: {
  readonly info: DocDto;
  readonly opener: RefObject<HTMLButtonElement | null>;
  onClose(): void;
  onMove(folder: string | null): Promise<void>;
}) {
  const docs = useDocs().data?.docs;
  const folders = useMemo(() => knownDocFolders(docs ?? []), [docs]);
  const folder = info.folder ?? null;
  const [draft, setDraft] = useState(folder ?? "");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const inputRef = useRef<HTMLInputElement>(null);
  const check = checkDocFolderInput(draft);

  const stop = (): void => {
    if (!busy) onClose();
  };
  const save = (event: FormEvent): void => {
    event.preventDefault();
    if (busy || !check.ok) return;
    if (check.folder === folder) {
      stop();
      return;
    }
    setBusy(true);
    setProblem(undefined);
    onMove(check.folder).then(onClose, (failure: unknown) => {
      setBusy(false);
      setProblem(messageOf(failure));
    });
  };

  return (
    <ModalDialog
      open
      title={`Move ${info.ref} to a folder`}
      onClose={stop}
      initialFocus={inputRef}
      finalFocus={opener}
    >
      <form onSubmit={save} className="flex flex-wrap items-start justify-end gap-2 p-4">
        <DocFolderField
          label={`Folder of ${info.ref}`}
          placeholder="Folder, e.g. pier/release (empty: Unfiled)"
          value={draft}
          onChange={setDraft}
          folders={folders}
          disabled={busy}
          className="basis-full"
          inputClassName={FIELD}
          inputRef={inputRef}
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
    </ModalDialog>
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
    ? "bg-ink-100 font-semibold text-ink-950 dark:bg-ink-700 dark:text-ink-50"
    : "text-ink-700 hover:bg-ink-100 hover:text-ink-950 dark:text-ink-300 dark:hover:bg-ink-800/60 dark:hover:text-white";
}

function TreeCount({ count }: { readonly count: number }) {
  return (
    <span className="ml-auto shrink-0 pl-2 font-mono text-[11px] text-ink-600 tabular-nums dark:text-ink-300">
      {count}
    </span>
  );
}

function DocFolderTreeNode({
  node,
  depth,
  selection,
  status,
  home,
  expanded,
  onToggle,
}: {
  readonly node: DocFolderNode;
  readonly depth: number;
  readonly selection: DocFolderSelection;
  readonly status: DocsStatusTab;
  readonly home: string | undefined;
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
          href={hashForDocs({ folder: node.path, status, home })}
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
              home={home}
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
  home,
  onHide,
}: {
  readonly tree: DocFolderTree;
  readonly selection: DocFolderSelection;
  readonly status: DocsStatusTab;
  /** The channel the list is narrowed to (T-913), kept by every link. */
  readonly home?: string | undefined;
  onHide(): void;
}) {
  // Folders the reader opened (true) or closed (false); the rest follow the selection.
  const [turned, setTurned] = useState<ReadonlyMap<string, boolean>>(
    () => new Map(),
  );
  const effectiveExpanded = useMemo(
    () => openDocFolders(turned, selection, tree),
    [selection, tree, turned],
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
        <h2 className={`${GROUP_LABEL} select-none`}>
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
            href={hashForDocs({ status, home })}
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
            home={home}
            expanded={effectiveExpanded}
            onToggle={toggle}
          />
        ))}
        {(tree.unfiled > 0 || selection === null) && (
          <li>
            <a
              href={hashForDocs({ folder: null, status, home })}
              aria-current={selection === null ? "page" : undefined}
              className={`${TREE_ROW} gap-1.5 py-1 pl-1.5 ${treeRowTone(selection === null)}`}
            >
              <span aria-hidden="true" className="size-3.5 shrink-0" />
              <span className={`min-w-0 truncate ${selection === null ? "" : "text-ink-500 dark:text-ink-400"}`}>Unfiled</span>
              <TreeCount count={tree.unfiled} />
            </a>
          </li>
        )}
      </ul>
    </nav>
  );
}
