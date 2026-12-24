/**
 * How a piece of a Doc is drawn inside another one: as the Doc's own page draws it, without the page's controls. Each
 * block says which it is in an attribute of its own, so nothing that looks for the blocks of the Doc around it finds
 * these.
 */

import { createElement, useContext, type ReactNode } from "react";
import type { Components } from "react-markdown";

import type { MarkdownNode } from "../messages/diagram.ts";
import { DocReadingContext, MarkdownPreBlock } from "../messages/Markdown.tsx";

const MARKED = ["p", "li", "blockquote", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6"] as const;

type BlockProps = { readonly node?: object | undefined; readonly children?: ReactNode; readonly className?: string | undefined; readonly style?: object | undefined };

const marked = (tag: (typeof MARKED)[number]) => function PassageBlock({ node, children, className, style }: BlockProps) {
  const block = useContext(DocReadingContext)?.scope.blockFor(node);
  return createElement(tag, { className, style, "data-passage-block": block?.blockId }, children);
};

export const passageComponents: Components = {
  ...Object.fromEntries(MARKED.map((tag) => [tag, marked(tag)])),
  pre: function PassagePre({ node, children }) {
    const block = useContext(DocReadingContext)?.scope.blockFor(node);
    return <div data-passage-block={block?.blockId}><MarkdownPreBlock node={node as MarkdownNode} deferMedia={false}>{children}</MarkdownPreBlock></div>;
  },
};
