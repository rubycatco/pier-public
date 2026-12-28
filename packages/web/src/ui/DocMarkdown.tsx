import { Children, createContext, isValidElement, useContext, type ComponentProps, type CSSProperties, type ReactNode } from "react";
import type { Components } from "react-markdown";

import { CHIP_BUTTON, Icon, ICON_BUTTON_SM } from "@pier/design/bits";
import { Tip } from "@pier/design/kit";

import { isLongHash } from "../messages/codeBlock.ts";
import type { MarkdownNode } from "../messages/diagram.ts";
import { DocReadingContext, MarkdownPreBlock } from "../messages/Markdown.tsx";
import { DocFold } from "./DocFolds.tsx";
import { Under } from "./DocUnder.tsx";

const SHOW_ONLY = "Show only this section";

/** The places marked in a Doc's text for a moment: a section whose link was copied, what a jump landed on. */
export interface DocMarks {
  readonly copiedSlug?: string | undefined;
  readonly blockId?: string | undefined;
  readonly row?: { readonly from: number; readonly to: number } | undefined;
  readonly headingSlug?: string | undefined;
}

/** Given around `Markdown`, which is not drawn again when they change: only the blocks that read them are. */
export const DocMarksContext = createContext<DocMarks>({});
/** Whether a to-do can be ticked where it is read (docPresses.ts). */
export const DocTicksContext = createContext(false);

const useMarked = (block: { readonly blockId: string } | undefined): boolean =>
  useContext(DocMarksContext).blockId === block?.blockId && block !== undefined;

function InlineCommentBadges({
  numbers,
  onSelect,
}: {
  readonly numbers: readonly number[];
  onSelect(commentNumber: number): void;
}) {
  if (numbers.length === 0) return null;
  return (
    <span data-doc-comment-badges="" className="ml-1.5 inline-flex flex-wrap items-center gap-1 align-baseline font-sans whitespace-nowrap select-none">
      {numbers.map((num) => (
        <button
          key={num}
          type="button"
          aria-label={`Jump to comment ${num}`}
          title={`Jump to comment [${num}]`}
          onClick={(event) => {
            event.stopPropagation();
            onSelect(num);
          }}
          className={CHIP_BUTTON}
        >
          <Icon name="thread" className="mr-1 size-3" />
          {num}
        </button>
      ))}
    </span>
  );
}

function DocPreBlock({ node, children }: { readonly node?: MarkdownNode | undefined; readonly children?: ReactNode }) {
  const docReading = useContext(DocReadingContext);
  const rendered = <MarkdownPreBlock node={node} deferMedia={false}>{children}</MarkdownPreBlock>;
  const block = docReading?.scope.blockFor(node);
  const highlighted = useMarked(block);
  const badges =
    docReading !== undefined && block !== undefined && block.commentNumbers.length > 0 ? (
      <InlineCommentBadges numbers={block.commentNumbers} onSelect={docReading.onSelectComment} />
    ) : null;
  if (block === undefined) return rendered;
  return (
    <div
      data-doc-block={block.blockId}
      data-doc-highlighted={highlighted ? "true" : undefined}
      className="scroll-mt-14 md:scroll-mt-5"
    >
      {rendered}
      {badges !== null && <div className="mt-1 flex justify-end">{badges}</div>}
    </div>
  );
}

function appendBeforeNestedList(children: ReactNode, badge: ReactNode): ReactNode {
  const items = Children.toArray(children);
  const listIndex = items.findIndex(
    (item) => isValidElement(item) && (item.type === "ul" || item.type === "ol"),
  );
  if (listIndex === -1) {
    return (
      <>
        {children}
        {badge}
      </>
    );
  }
  return (
    <>
      {items.slice(0, listIndex)}
      {badge}
      {items.slice(listIndex)}
    </>
  );
}

function DocHeadingBlock({
  Tag,
  node,
  children,
}: {
  readonly Tag: "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
  readonly node: object | undefined;
  readonly children: ReactNode;
}) {
  const docReading = useContext(DocReadingContext);
  const marks = useContext(DocMarksContext);
  if (docReading === undefined) return <Tag>{children}</Tag>;
  const heading = docReading.scope.headingFor(node);
  const block = docReading.scope.blockFor(node);
  const highlighted =
    (block !== undefined && marks.blockId === block.blockId) ||
    (heading !== undefined && marks.headingSlug === heading.slug);
  const copied = heading !== undefined && marks.copiedSlug === heading.slug;
  const copyLink = docReading.onCopySectionLink;
  const badges =
    block !== undefined && block.commentNumbers.length > 0 ? (
      <InlineCommentBadges numbers={block.commentNumbers} onSelect={docReading.onSelectComment} />
    ) : null;

  return (
    <>
      <Tag
        data-doc-from={fromOf(node)}
        id={heading?.domId}
        data-doc-heading={heading?.slug}
        data-doc-block={block?.blockId}
        data-doc-highlighted={highlighted ? "true" : undefined}
        className="group/heading scroll-mt-14 md:scroll-mt-5"
      >
        {children}
        {heading && <DocFold label={heading.text} scope={docReading.scope} />}
        {badges}
        {copyLink !== undefined && heading !== undefined && heading.depth <= 3 && heading.slug !== docReading.omittedLeadingH1Slug && (
          // Kept on one line: under a long heading on a phone it takes a line of its own. It makes no line higher.
          <span className={`ml-1.5 whitespace-nowrap ${copied ? "" : "opacity-0 group-hover/heading:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100"}`}>
            <button
              type="button"
              aria-label={copied ? `Copied link to ${heading.text}` : `Copy link to ${heading.text}`}
              title={copied ? "Copied link" : "Copy link to section"}
              onClick={() => copyLink(heading)}
              className={`${ICON_BUTTON_SM} -my-1`}
            >
              {copied ? "✓" : "#"}
            </button>
            {docReading.onlySlug !== heading.slug && (
              <Tip label={SHOW_ONLY}>
                <button
                  type="button"
                  aria-label={`${SHOW_ONLY}: ${heading.text}`}
                  onClick={() => docReading.onShowOnly(heading)}
                  className={`${ICON_BUTTON_SM} -my-1 pointer-coarse:-my-2 pointer-coarse:h-9 pointer-coarse:w-auto print:hidden`}
                >
                  <Icon name="frame" className="size-3.5 pointer-coarse:hidden" />
                  {/* A finger has no hover to say what the icon does. */}
                  <span className="hidden px-1.5 font-sans text-xs font-normal pointer-coarse:inline">Only this section</span>
                </button>
              </Tip>
            )}
          </span>
        )}
      </Tag>
      <Under node={node} />
    </>
  );
}

function DocParagraph({ node, children }: { readonly node?: object | undefined; readonly children?: ReactNode }) {
  const docReading = useContext(DocReadingContext);
  const block = docReading?.scope.blockFor(node);
  const highlighted = useMarked(block);
  return (
    <>
      <p
        data-doc-block={block?.blockId}
        data-doc-highlighted={highlighted ? "true" : undefined}
        className="scroll-mt-14 md:scroll-mt-5"
      >
        {children}
        {docReading !== undefined && block !== undefined && block.commentNumbers.length > 0 && (
          <InlineCommentBadges numbers={block.commentNumbers} onSelect={docReading.onSelectComment} />
        )}
      </p>
      <Under node={node} />
    </>
  );
}

function DocListItem({
  node,
  children,
  className,
}: {
  readonly node?: object | undefined;
  readonly children?: ReactNode;
  readonly className?: string | undefined;
}) {
  const docReading = useContext(DocReadingContext);
  const block = docReading?.scope.blockFor(node);
  const highlighted = useMarked(block);
  const badge =
    docReading !== undefined && block !== undefined && block.commentNumbers.length > 0 ? (
      <InlineCommentBadges numbers={block.commentNumbers} onSelect={docReading.onSelectComment} />
    ) : null;
  return (
    <li
      data-doc-from={fromOf(node)}
      data-doc-block={block?.blockId}
      data-doc-highlighted={highlighted ? "true" : undefined}
      className={["scroll-mt-14 md:scroll-mt-5", className].filter(Boolean).join(" ")}
    >
      {appendBeforeNestedList(children, <>{badge}<Under node={node} /></>)}
      {docReading && block && <DocFold label="list" scope={docReading.scope} />}
    </li>
  );
}

function DocBlockquote({ node, children }: { readonly node?: object | undefined; readonly children?: ReactNode }) {
  const docReading = useContext(DocReadingContext);
  const block = docReading?.scope.blockFor(node);
  const highlighted = useMarked(block);
  return (
    <blockquote
      data-doc-from={fromOf(node)}
      data-doc-block={block?.blockId}
      data-doc-highlighted={highlighted ? "true" : undefined}
      className="scroll-mt-14 md:scroll-mt-5"
    >
      {children}
      {docReading !== undefined && block !== undefined && block.commentNumbers.length > 0 && (
        <InlineCommentBadges numbers={block.commentNumbers} onSelect={docReading.onSelectComment} />
      )}
    </blockquote>
  );
}

function DocCell({ Tag, node, children, style }: {
  readonly Tag: "td" | "th";
  readonly node?: object | undefined;
  readonly children?: ReactNode;
  readonly style?: CSSProperties | undefined;
}) {
  const docReading = useContext(DocReadingContext);
  const block = docReading?.scope.blockFor(node);
  const { blockId, row } = useContext(DocMarksContext);
  const highlighted = block && (blockId === block.blockId || (row && block.start >= row.from && block.end <= row.to));
  return (
    <Tag
      style={style}
      data-doc-block={block?.blockId}
      data-doc-highlighted={highlighted ? "true" : undefined}
      className="scroll-mt-14 md:scroll-mt-5"
    >
      {children}
      {docReading !== undefined && block !== undefined && block.commentNumbers.length > 0 && (
        <InlineCommentBadges numbers={block.commentNumbers} onSelect={docReading.onSelectComment} />
      )}
    </Tag>
  );
}

function DocRow({ node, children }: { readonly node?: object | undefined; readonly children?: ReactNode }) {
  return (
    <>
      <tr data-doc-from={fromOf(node)}>{children}</tr>
      <Under node={node} cells={Children.toArray(children).filter(isValidElement).length} />
    </>
  );
}

/** Where an element begins in the text, for one without words to be found by. */
const fromOf = (node: object | undefined): number | undefined => (node as { position?: { start?: { offset?: number } } } | undefined)?.position?.start?.offset;

/** Only Doc pages need section controls, comment badges and passage highlighting. */
function DocBox({ node: _node, ...box }: ComponentProps<"input"> & { readonly node?: object | undefined }) {
  return <input {...box} disabled={!useContext(DocTicksContext)} readOnly />;
}

export const docComponents: Components = {
  pre: DocPreBlock,
  code: ({ node: _node, ...props }) => <code {...props} data-doc-hash={isLongHash(props.children) || undefined} />,
  h1: ({ node, children }) => <DocHeadingBlock Tag="h1" node={node}>{children}</DocHeadingBlock>,
  h2: ({ node, children }) => <DocHeadingBlock Tag="h2" node={node}>{children}</DocHeadingBlock>,
  h3: ({ node, children }) => <DocHeadingBlock Tag="h3" node={node}>{children}</DocHeadingBlock>,
  h4: ({ node, children }) => <DocHeadingBlock Tag="h4" node={node}>{children}</DocHeadingBlock>,
  h5: ({ node, children }) => <DocHeadingBlock Tag="h5" node={node}>{children}</DocHeadingBlock>,
  h6: ({ node, children }) => <DocHeadingBlock Tag="h6" node={node}>{children}</DocHeadingBlock>,
  p: DocParagraph,
  li: DocListItem,
  input: DocBox,
  blockquote: DocBlockquote,
  tr: DocRow,
  td: (props) => <DocCell Tag="td" {...props} />,
  th: (props) => <DocCell Tag="th" {...props} />,
};
