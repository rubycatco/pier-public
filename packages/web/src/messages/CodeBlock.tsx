import { toJsxRuntime } from "hast-util-to-jsx-runtime";
import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Fragment, jsx, jsxs } from "react/jsx-runtime";

import { Icon, ICON_BUTTON_SM } from "@pier/design/bits";
import { reportFailure } from "@pier/design/kit";

import { FoldToggle, keepReadingPlace, type PendingFold } from "../ui/FoldToggle.tsx";
import { alignedColumns, foldedCodeLines, type CodeBlockInfo } from "./codeBlock.ts";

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
 * Both selection and Copy take the source as written. Only the browser wraps it.
 * Colouring replaces the text in the same code element, so a message can track its
 * natural height across highlighting, font changes and pane resizes.
 */
export function CodeBlock({ info }: { readonly info: CodeBlockInfo }) {
  const { source, language, grammar } = info;
  const [coloured, setColoured] = useState<{ readonly key: string; readonly code: ReactNode }>();
  const key = `${grammar ?? ""}\n${source}`;
  const fold = useContext(CodeFoldContext);
  const columns = useMemo(() => alignedColumns(source, language), [source, language]);
  const codeRef = useRef<HTMLElement>(null);
  const [lines, setLines] = useState<number>();
  const [open, setOpen] = useState(false);
  const blockRef = useRef<HTMLDivElement>(null);
  const pendingRef = useRef<PendingFold | undefined>(undefined);

  useLayoutEffect(() => {
    const code = codeRef.current;
    if (fold === undefined || code === null) return;
    const measure = () => setLines(foldedCodeLines(code.clientHeight, Number.parseFloat(getComputedStyle(code).lineHeight)));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(code);
    return () => observer.disconnect();
  }, [fold]);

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
  const canFold = fold !== undefined && lines !== undefined;
  const highlighted = coloured?.key === key;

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
    <div ref={blockRef} className="code-block" data-code-fold={canFold ? (open ? "expanded" : "folded") : undefined}>
      <pre data-columns={columns}>
        <code ref={codeRef} className={language ? `${highlighted ? "hljs " : ""}language-${language}` : undefined}>
          {highlighted ? coloured.code : source}
        </code>
      </pre>
      <div className="code-block-tools" data-lang={language}>
        <CopyButton source={source} />
      </div>
      {canFold && <FoldToggle what="code" expanded={open} onClick={toggle} expandLabel={`Show all ${lines} lines`} />}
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
      className={ICON_BUTTON_SM}
      aria-label={copied ? "Copied code" : "Copy code"}
      title={copied ? "Copied" : "Copy code"}
    >
      <Icon name={copied ? "check" : "copy"} className="size-3.5" />
    </button>
  );
}
