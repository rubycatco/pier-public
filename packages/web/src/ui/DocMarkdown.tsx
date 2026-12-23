import { Children, isValidElement, useContext, type CSSProperties, type ReactNode } from "react";
import type { Components } from "react-markdown";

import { isLongHash } from "../messages/codeBlock.ts";
import type { MarkdownNode } from "../messages/diagram.ts";
import { DocReadingContext, MarkdownPreBlock } from "../messages/Markdown.tsx";
import { CHIP_BUTTON, Icon, ICON_BUTTON_SM } from "./bits.tsx";
import { DocFold } from "./DocFolds.tsx";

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
  const highlighted = block !== undefined && docReading?.highlightedBlockId === block.blockId;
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
  if (badge === null) return children;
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
  if (docReading === undefined) return <Tag>{children}</Tag>;
  const heading = docReading.scope.headingFor(node);
  const block = docReading.scope.blockFor(node);
  const highlighted =
    (block !== undefined && docReading.highlightedBlockId === block.blockId) ||
    (heading !== undefined && docReading.highlightedHeadingSlug === heading.slug);
  const copied = heading !== undefined && docReading.copiedSlug === heading.slug;
  const badges =
    block !== undefined && block.commentNumbers.length > 0 ? (
      <InlineCommentBadges numbers={block.commentNumbers} onSelect={docReading.onSelectComment} />
    ) : null;

  return (
    <Tag
      id={heading?.domId}
      data-doc-heading={heading?.slug}
      data-doc-block={block?.blockId}
      data-doc-highlighted={highlighted ? "true" : undefined}
      className="group/heading scroll-mt-14 md:scroll-mt-5"
    >
      {children}
      {heading && <DocFold label={heading.text} scope={docReading.scope} />}
      {badges}
      {heading !== undefined && heading.depth <= 3 && heading.slug !== docReading.omittedLeadingH1Slug && (
        <span className={copied ? "ml-1.5" : "ml-1.5 opacity-0 group-hover/heading:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-70"}>
          <button
            type="button"
            aria-label={copied ? `Copied link to ${heading.text}` : `Copy link to ${heading.text}`}
            title={copied ? "Copied link" : "Copy link to section"}
            onClick={() => docReading.onCopySectionLink(heading)}
            className={ICON_BUTTON_SM}
          >
            {copied ? "✓" : "#"}
          </button>
        </span>
      )}
    </Tag>
  );
}

function DocParagraph({ node, children }: { readonly node?: object | undefined; readonly children?: ReactNode }) {
  const docReading = useContext(DocReadingContext);
  const block = docReading?.scope.blockFor(node);
  const highlighted = block !== undefined && docReading?.highlightedBlockId === block.blockId;
  return (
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
  const highlighted = block !== undefined && docReading?.highlightedBlockId === block.blockId;
  const badge =
    docReading !== undefined && block !== undefined && block.commentNumbers.length > 0 ? (
      <InlineCommentBadges numbers={block.commentNumbers} onSelect={docReading.onSelectComment} />
    ) : null;
  return (
    <li
      data-doc-block={block?.blockId}
      data-doc-highlighted={highlighted ? "true" : undefined}
      className={["scroll-mt-14 md:scroll-mt-5", className].filter(Boolean).join(" ")}
    >
      {appendBeforeNestedList(children, badge)}
      {docReading && block && <DocFold label="list" scope={docReading.scope} />}
    </li>
  );
}

function DocBlockquote({ node, children }: { readonly node?: object | undefined; readonly children?: ReactNode }) {
  const docReading = useContext(DocReadingContext);
  const block = docReading?.scope.blockFor(node);
  const highlighted = block !== undefined && docReading?.highlightedBlockId === block.blockId;
  return (
    <blockquote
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
  const row = docReading?.highlightedRow;
  const highlighted = block && (docReading?.highlightedBlockId === block.blockId || (row && block.start >= row.from && block.end <= row.to));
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

/** Only Doc pages need section controls, comment badges and passage highlighting. */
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
  blockquote: DocBlockquote,
  td: (props) => <DocCell Tag="td" {...props} />,
  th: (props) => <DocCell Tag="th" {...props} />,
};
