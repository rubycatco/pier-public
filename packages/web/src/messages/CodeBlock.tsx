import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";

import { Icon } from "../ui/bits.tsx";
import { FoldToggle, keepReadingPlace, type PendingFold } from "../ui/FoldToggle.tsx";
import { reportFailure } from "../ui/kit.tsx";
import { CODE_FOLD_SHOWN_LINES, foldedCodeLines, type CodeBlockInfo } from "./codeBlock.ts";

/**
 * A message body's long blocks of code fold (T-321) when its `<Markdown>` is given this; elsewhere (a Doc, MEMORY, a
 * Task's brief) they show whole. The body hears when the reader opens or closes one.
 */
export interface CodeFold {
  /** The reader opens (`true`) or closes a block: called before the change is laid out. */
  readonly willToggle?: ((opened: boolean) => void) | undefined;
  /** The opened or closed block is laid out: called before it is painted. */
  readonly toggled?: (() => void) | undefined;
}

export const CodeFoldContext = createContext<CodeFold | undefined>(undefined);

/** A folded block's height: its first lines, and the room above them for the language and Copy (`pt-7`, `pb-3`). */
const FOLDED_STYLE = { maxHeight: `calc(${CODE_FOLD_SHOWN_LINES}lh + 2.5rem)` } as const;

type Highlight = typeof import("./highlight.ts").highlight;

let loading: Promise<Highlight | undefined> | undefined;

/**
 * The grammars, fetched once for the whole page. Colour is not worth a reload:
 * a failed fetch (the page navigating away, a dropped connection) resolves to
 * undefined instead of rejecting, so Vite raises no `vite:preloadError` and
 * `installPreloadErrorRecovery` does not reload the page for it. The code stays
 * uncoloured, and the next block to be shown tries again.
 */
function loadHighlight(): Promise<Highlight | undefined> {
  loading ??= import("./highlight.ts").then(
    (module) => module.highlight,
    () => {
      loading = undefined;
      return undefined;
    },
  );
  return loading;
}

/**
 * A block of code: the language its author gave and a Copy button above the
 * code, outside what scrolls sideways, so neither ever covers it. The code is
 * shown as written at once and coloured once the grammars have arrived. The
 * language is drawn by CSS from `data-lang` and the button cannot be selected:
 * selecting the code, and quoting it in a Doc comment, takes only the code.
 * In a message, a long block shows its first lines until opened; all of it is
 * still on the page, so Copy and the browser's search take all of it.
 */
export function CodeBlock({ info, children }: { readonly info: CodeBlockInfo; readonly children: ReactNode }) {
  const { source, language, grammar } = info;
  const [coloured, setColoured] = useState<{ readonly key: string; readonly code: ReactNode }>();
  const key = `${grammar ?? ""}\n${source}`;
  const fold = useContext(CodeFoldContext);
  const lines = fold === undefined ? undefined : foldedCodeLines(source);
  const [open, setOpen] = useState(false);
  const blockRef = useRef<HTMLDivElement>(null);
  const pendingRef = useRef<PendingFold | undefined>(undefined);

  useLayoutEffect(() => {
    const pending = pendingRef.current;
    if (pending === undefined) return;
    pendingRef.current = undefined;
    keepReadingPlace(blockRef.current, pending);
    fold?.toggled?.();
  }, [open, fold]);

  const toggle = (): void => {
    pendingRef.current = open ? { kind: "collapse" } : { kind: "expand", topBefore: blockRef.current?.getBoundingClientRect().top };
    fold?.willToggle?.(!open);
    setOpen(!open);
  };
  const folded = lines !== undefined && !open;

  useEffect(() => {
    if (grammar === undefined) return;
    let live = true;
    void loadHighlight().then((highlight) => {
      // Without the grammars the code is still there, uncoloured.
      const tree = live && highlight !== undefined ? highlight(source, grammar) : undefined;
      if (tree === undefined) return;
      setColoured({ key: `${grammar}\n${source}`, code: toJsxRuntime(tree, { Fragment, jsx, jsxs }) });
    });
    return () => {
      live = false;
    };
  }, [grammar, source]);

  return (
    <div ref={blockRef} className="code-block" data-code-fold={lines === undefined ? undefined : open ? "expanded" : "folded"}>
      {coloured?.key === key ? (
        <pre style={folded ? FOLDED_STYLE : undefined}>
          <code className={`hljs language-${language ?? ""}`}>{coloured.code}</code>
        </pre>
      ) : (
        <pre style={folded ? FOLDED_STYLE : undefined}>{children}</pre>
      )}
      <div className="code-block-tools" data-lang={language}>
        <CopyButton source={source} />
      </div>
      {lines !== undefined && <FoldToggle what="code" expanded={open} onClick={toggle} expandLabel={`Show all ${lines} lines`} />}
    </div>
  );
}

function CopyButton({ source }: { readonly source: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  const copy = (): void => {
    if (navigator.clipboard?.writeText === undefined) {
      reportFailure("Could not copy the code", "Clipboard access is not available in this browser.");
      return;
    }
    void navigator.clipboard.writeText(source).then(
      () => {
        setCopied(true);
        clearTimeout(timer.current);
        timer.current = setTimeout(() => setCopied(false), 1_500);
      },
      (failure: unknown) => {
        reportFailure("Could not copy the code", failure instanceof Error ? failure.message : String(failure));
      },
    );
  };

  return (
    <button
      type="button"
      onClick={copy}
      className="code-block-copy"
      data-copied={copied ? "true" : undefined}
      aria-label={copied ? "Copied code" : "Copy code"}
      title={copied ? "Copied" : "Copy code"}
    >
      <Icon name={copied ? "check" : "copy"} className="size-3.5" />
      {copied && <span>Copied</span>}
    </button>
  );
}
