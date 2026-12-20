import { Children, createContext, isValidElement, memo, useContext, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

import { MENTION_ALL } from "@pier/shared/protocol";

import { fingerTriggerTitle } from "../agents/fingerCard.ts";
import type { DocHeading, DocReadingScope } from "../docs/toc.ts";
import { internalHashFromHref } from "../routes.ts";
import { AttachmentImage, AttachmentLink, isAttachmentPath, MarkdownAttachmentContext } from "../ui/Attachments.tsx";
import { MemberFingerPopover } from "../ui/MemberFingerCard.tsx";
import { RefPreviewLink } from "../ui/RefPreviewCard.tsx";
import { createLazyComponent, LazySlot } from "../ui/LazySlot.tsx";
import { PlaceLink } from "../ui/TaskLink.tsx";
import { Avatar, Icon, OUTLINE_BUTTON } from "../ui/bits.tsx";
import { CodeBlock, CodeFoldContext, type CodeFold } from "./CodeBlock.tsx";
import { Diagram } from "./Diagram.tsx";
import { autolinkEnd } from "./autolinkEnd.ts";
import { codeBlockInfo, isLongHash } from "./codeBlock.ts";
import type { MarkdownNode } from "./diagram.ts";
import { htmlAsText } from "./htmlAsText.ts";
import { attachmentFilename, createAttachmentScope, type HastNode } from "./imagePreview.ts";
import { everyoneMentionTitle, pierRefs, pierRefTag, type EveryoneMention, type MentionedActor } from "./pierRefs.ts";
import { groupMessageAttachments } from "./messageAttachments.ts";
import { PaintGroupsContext, paintGroups } from "./paintGroups.ts";
import { refPreviewTarget } from "./refPreview.ts";
import { RICH_BLOCK_LABEL, richBlockOf, type RichBlock } from "./richBlock.ts";
import { highlightTldr } from "./tldrFold.ts";

/** Inline badge for a `T-n`, `D-n`, `#channel:seq`, `#channel`, or `dm:<a>+<b>:<seq>` reference in prose and compact rows. */
export const INLINE_REF_TAG =
  "inline-flex items-baseline rounded border border-ink-300/80 bg-ink-50/90 px-1 font-mono text-[0.85em] leading-[1.35] font-medium text-ink-800 tabular-nums no-underline transition-colors hover:border-signal-400 hover:bg-signal-50 hover:text-ink-950 dark:border-ink-700 dark:bg-ink-800/80 dark:text-ink-200 dark:hover:border-signal-500 dark:hover:bg-ink-800";

/** Inline trigger pill for a valid `@handle` mention of another actor in message prose. */
export const INLINE_MENTION_LINK =
  "inline-flex max-w-full cursor-pointer items-baseline rounded bg-sky-50 px-1 py-px font-sans leading-[1.35] font-medium break-all text-sky-800 no-underline ring-1 ring-sky-700/20 ring-inset outline-signal-500 transition-colors hover:bg-sky-100 hover:text-sky-950 hover:ring-sky-700/35 focus-visible:outline-offset-1 dark:bg-sky-950/65 dark:text-sky-200 dark:ring-sky-400/30 dark:hover:bg-sky-900/70 dark:hover:text-sky-100 dark:hover:ring-sky-400/50";

/** Inline button pill for a valid `@handle` mention of the signed-in reader, standing out even on `mentionsMe` amber rows. */
export const INLINE_MENTION_SELF =
  "inline-flex max-w-full cursor-pointer items-baseline rounded bg-amber-200/80 px-1 py-px font-sans leading-[1.35] font-semibold break-all text-amber-950 ring-1 ring-amber-600/35 ring-inset outline-signal-500 transition-colors hover:bg-amber-200 hover:ring-amber-700/45 active:bg-amber-300/80 focus-visible:outline-offset-1 dark:bg-amber-500/25 dark:text-amber-100 dark:ring-amber-400/45 dark:hover:bg-amber-500/35 dark:hover:ring-amber-300/60 dark:active:bg-amber-500/45";

interface PierRefsContextValue {
  /** Lowercase channel names (without `#`) known in the signed-in workspace. */
  readonly knownChannels?: ReadonlySet<string> | undefined;
  /** Signed-in viewer's handle (case-insensitive), for resolving `dm:<a>+<b>:<seq>` references. */
  readonly myHandle?: string | undefined;
}

/** Workspace-wide reference context (`knownChannels`, `myHandle`), supplied once by `Workspace`. */
export const PierRefsContext = createContext<PierRefsContextValue | undefined>(undefined);

const MarkdownViewerHandleContext = createContext<string | undefined>(undefined);

export interface MarkdownMentionOptions {
  /** Actors the server counted as mentions for this message, keyed by lowercase handle. */
  readonly actors: ReadonlyMap<string, MentionedActor>;
  /** Signed-in actor's handle (case-insensitive); self mentions render with self styling and a copy-handle action in their member card. */
  readonly myHandle?: string | undefined;
  /** Called when the reader copies their own handle from a self-mention member card. */
  readonly onCopySelf?: ((handle: string) => void) | undefined;
  /** The message's `@all` (T-402), shown as a mention of everyone it reached; it opens nobody's direct conversation. */
  readonly everyone?: EveryoneMention | undefined;
}

const MarkdownMentionsContext = createContext<MarkdownMentionOptions | undefined>(undefined);

export interface DocReadingOptions {
  readonly scope: DocReadingScope;
  readonly omittedLeadingH1Slug?: string | null | undefined;
  readonly copiedSlug?: string | undefined;
  readonly highlightedBlockId?: string | undefined;
  readonly highlightedHeadingSlug?: string | undefined;
  onCopySectionLink(heading: DocHeading): void;
  onSelectComment(commentNumber: number): void;
}

const DocReadingContext = createContext<DocReadingOptions | undefined>(undefined);

interface RichBlocksOptions {
  /** The text's `html` blocks are pages (`richBlockOf`). */
  readonly htmlBlocks: boolean;
  /** Its blocks show as buttons that draw them (`deferBlocks`). */
  readonly defer: boolean;
}

const RichBlocksContext = createContext<RichBlocksOptions>({ htmlBlocks: false, defer: false });

/** What draws a Task view or an html block: loaded with the first one shown. */
const LazyRichBlockView = createLazyComponent(async () => (await import("./richBlocks.tsx")).RichBlockView);

/** Fetches what draws Task views and html blocks ahead of a page that shows them often, so they draw at once. */
export const preloadRichBlocks = LazyRichBlockView.preload;

const DEFERRED_ICON = { diagram: "diagram", "task-view": "board", html: "docs" } as const;

/** A block drawn as what it is: a diagram in its frame, a Task view or a page once what draws them has loaded. */
function ShownRichBlock({ block, code }: { readonly block: RichBlock; readonly code: ReactNode }) {
  if (block.kind === "diagram") return <Diagram key={block.source} source={block.source} />;
  return (
    <LazySlot resetKey={block.source} fallback={code}>
      <LazyRichBlockView block={block} code={code} />
    </LazySlot>
  );
}

/**
 * A block where many texts share little room (`deferBlocks`): a button that draws it where it is, so the list loads
 * no frame and asks for no Tasks until the reader wants one, and never shows its source instead.
 */
function DeferredRichBlock({ block, code }: { readonly block: RichBlock; readonly code: ReactNode }) {
  const [shown, setShown] = useState(false);
  // Such a list's row is a link stretched under everything in it (`::after`): the drawn block stays above it, as its
  // button was, so zooming a diagram or turning a view to Source works there instead of opening the row (T-1177:12).
  if (shown) {
    return (
      <div data-rich-block={block.kind} className="relative z-10">
        <ShownRichBlock block={block} code={code} />
      </div>
    );
  }
  return (
    <p data-rich-block={block.kind}>
      <button type="button" className={`${OUTLINE_BUTTON} relative z-10`} onClick={() => setShown(true)}>
        <Icon name={DEFERRED_ICON[block.kind]} className="size-3.5" />
        {RICH_BLOCK_LABEL[block.kind]}
      </button>
    </p>
  );
}

function singleTextChild(children: unknown): string | undefined {
  if (typeof children === "string") return children;
  if (Array.isArray(children) && children.length === 1 && typeof children[0] === "string") return children[0];
  return undefined;
}

function wrapsAttachmentImage(node: HastNode | undefined): boolean {
  for (const child of node?.children ?? []) {
    if (child.type === "element" && child.tagName === "img" && typeof child.properties?.src === "string" && isAttachmentPath(child.properties.src)) {
      return true;
    }
    if (wrapsAttachmentImage(child)) return true;
  }
  return false;
}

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
          className="inline-flex h-[18px] items-center gap-0.5 rounded-full border border-signal-300 bg-signal-50 pr-1.5 pl-1 align-[0.1em] text-[11px] leading-none font-semibold text-signal-800 tabular-nums transition-colors hover:border-signal-500 hover:bg-signal-100 dark:border-signal-700/80 dark:bg-signal-950/70 dark:text-signal-200 dark:hover:border-signal-500"
        >
          <Icon name="thread" className="size-3" />
          {num}
        </button>
      ))}
    </span>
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
      {badges}
      {heading !== undefined && heading.depth <= 3 && heading.slug !== docReading.omittedLeadingH1Slug && (
        <button
          type="button"
          aria-label={copied ? `Copied link to ${heading.text}` : `Copy link to ${heading.text}`}
          title={copied ? "Copied link" : "Copy link to section"}
          onClick={() => docReading.onCopySectionLink(heading)}
          className={`ml-1.5 inline-flex items-center justify-center rounded px-1.5 py-0.5 align-middle font-sans text-xs font-medium select-none transition-opacity ${
            copied
              ? "bg-signal-50 text-signal-700 opacity-100 ring-1 ring-signal-300 ring-inset dark:bg-signal-950/70 dark:text-signal-300 dark:ring-signal-700"
              : "text-ink-400 opacity-0 pointer-coarse:opacity-70 group-hover/heading:opacity-100 focus-visible:opacity-100 hover:bg-ink-100 hover:text-signal-600 dark:text-ink-500 dark:hover:bg-ink-800 dark:hover:text-signal-400"
          }`}
        >
          {copied ? "Copied" : "#"}
        </button>
      )}
    </Tag>
  );
}

function DocPreBlock({
  node,
  deferMedia,
  children,
}: {
  readonly node: MarkdownNode | undefined;
  readonly deferMedia: boolean;
  readonly children: ReactNode;
}) {
  const docReading = useContext(DocReadingContext);
  const blocks = useContext(RichBlocksContext);
  const block = docReading?.scope.blockFor(node);
  const highlighted = block !== undefined && docReading?.highlightedBlockId === block.blockId;
  const badges =
    docReading !== undefined && block !== undefined && block.commentNumbers.length > 0 ? (
      <InlineCommentBadges numbers={block.commentNumbers} onSelect={docReading.onSelectComment} />
    ) : null;
  const rendered = (() => {
    const info = deferMedia ? undefined : codeBlockInfo(node);
    const code = info === undefined ? <pre>{children}</pre> : <CodeBlock info={info}>{children}</CodeBlock>;
    const rich = richBlockOf(node, blocks);
    if (rich === undefined) return code;
    return blocks.defer ? <DeferredRichBlock block={rich} code={code} /> : <ShownRichBlock block={rich} code={code} />;
  })();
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

function DocTableCell({
  node,
  children,
  style,
}: {
  readonly node?: object | undefined;
  readonly children?: ReactNode;
  readonly style?: CSSProperties | undefined;
}) {
  const docReading = useContext(DocReadingContext);
  const block = docReading?.scope.blockFor(node);
  const highlighted = block !== undefined && docReading?.highlightedBlockId === block.blockId;
  return (
    <td
      style={style}
      data-doc-block={block?.blockId}
      data-doc-highlighted={highlighted ? "true" : undefined}
      className="scroll-mt-14 md:scroll-mt-5"
    >
      {children}
      {docReading !== undefined && block !== undefined && block.commentNumbers.length > 0 && (
        <InlineCommentBadges numbers={block.commentNumbers} onSelect={docReading.onSelectComment} />
      )}
    </td>
  );
}

function DocTableHeader({
  node,
  children,
  style,
}: {
  readonly node?: object | undefined;
  readonly children?: ReactNode;
  readonly style?: CSSProperties | undefined;
}) {
  const docReading = useContext(DocReadingContext);
  const block = docReading?.scope.blockFor(node);
  const highlighted = block !== undefined && docReading?.highlightedBlockId === block.blockId;
  return (
    <th
      style={style}
      data-doc-block={block?.blockId}
      data-doc-highlighted={highlighted ? "true" : undefined}
      className="scroll-mt-14 md:scroll-mt-5"
    >
      {children}
      {docReading !== undefined && block !== undefined && block.commentNumbers.length > 0 && (
        <InlineCommentBadges numbers={block.commentNumbers} onSelect={docReading.onSelectComment} />
      )}
    </th>
  );
}

function MarkdownLink({
  node,
  href,
  children,
}: {
  readonly node?: HastNode | undefined;
  readonly href?: string | undefined;
  readonly children?: ReactNode;
}) {
  const mentions = useContext(MarkdownMentionsContext);
  const viewerHandle = useContext(MarkdownViewerHandleContext);
  const origin = typeof window === "undefined" ? undefined : window.location.origin;
  const pathname = typeof window === "undefined" ? "/" : window.location.pathname;
  const internalHash = internalHashFromHref(href, origin, pathname);
  const label = singleTextChild(children);
  const refTag = label === undefined ? undefined : pierRefTag(internalHash ?? href, label, { myHandle: viewerHandle });
  if (refTag !== undefined && (internalHash ?? href) !== undefined) {
    if (refTag.kind === "mention") {
      const everyone = mentions?.everyone;
      if (refTag.handle === MENTION_ALL && everyone !== undefined) {
        return (
          <span
            data-pier-mention={everyone.me ? "self" : "other"}
            data-pier-mention-all={everyone.count}
            title={everyoneMentionTitle(everyone.count)}
            className={(everyone.me ? INLINE_MENTION_SELF : INLINE_MENTION_LINK).replace("cursor-pointer", "cursor-default")}
          >
            {children}
          </span>
        );
      }
      const actor = mentions?.actors.get(refTag.handle);
      if (actor !== undefined) {
        // By the handle it has now: the text may name it by one a renamed agent had.
        const isSelf = mentions?.myHandle !== undefined && actor.handle.toLowerCase() === mentions.myHandle.toLowerCase();
        return (
          <MemberFingerPopover
            handle={actor.handle}
            fallbackDisplayName={actor.display_name}
            onCopyHandle={isSelf ? mentions?.onCopySelf : undefined}
            triggerProps={{
              "data-pier-ref": refTag.ref,
              "data-pier-mention": isSelf ? "self" : "other",
              "data-finger-trigger": actor.handle,
              title: fingerTriggerTitle(actor),
              className: isSelf ? INLINE_MENTION_SELF : INLINE_MENTION_LINK,
            }}
          >
            {/* The avatar stands where the `@` was; the `@` stays in the text for copying and screen readers (T-928). */}
            {label?.startsWith("@") === true ? (
              <>
                <span aria-hidden="true" data-mention-face className="mr-[0.2em] self-center">
                  <Avatar handle={actor.handle} agent={actor.agent === true} size="icon-sm" seed={actor.avatar_seed} />
                </span>
                <span className="text-[0px]">@</span>
                {label.slice(1)}
              </>
            ) : (
              children
            )}
          </MemberFingerPopover>
        );
      }
    } else {
      const target = refPreviewTarget(refTag, viewerHandle);
      return target === undefined ? (
        <PlaceLink href={(internalHash ?? href)!} data-pier-ref={refTag.ref} className={INLINE_REF_TAG}>
          {children}
        </PlaceLink>
      ) : (
        <RefPreviewLink href={(internalHash ?? href)!} pierRef={refTag.ref} target={target} className={INLINE_REF_TAG}>
          {children}
        </RefPreviewLink>
      );
    }
  }
  return isAttachmentPath(href) ? (
    wrapsAttachmentImage(node) ? (
      <>{children}</>
    ) : (
      <AttachmentLink href={href} node={node} card={node?.properties?.dataFileCard === true}>
        {children}
      </AttachmentLink>
    )
  ) : internalHash !== undefined ? (
    <PlaceLink href={internalHash}>{children}</PlaceLink>
  ) : (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function createComponents(deferMedia: boolean, enableDocReading: boolean): Components {
  const base: Components = {
    a: ({ node, href, children }) => (
      <MarkdownLink node={node} href={href}>
        {children}
      </MarkdownLink>
    ),
    // Loading an image from elsewhere tells its host who is reading: the page shows where it is instead.
    // An attachment is on this server, so it is shown unless media loading is deferred (such as on Board cards).
    img: ({ node, src, alt }) => {
      const address = typeof src === "string" ? src : undefined;
      if (isAttachmentPath(address)) {
        if (deferMedia) {
          const label = alt !== undefined && alt.trim() !== "" ? alt.trim() : attachmentFilename(address, "attachment");
          return (
            <AttachmentLink href={address} node={node}>
              {label}
            </AttachmentLink>
          );
        }
        return <AttachmentImage src={address} alt={alt} node={node} />;
      }
      return (
        <a href={address} target="_blank" rel="noopener noreferrer">
          {alt === undefined || alt === "" ? (address ?? "image") : alt}
        </a>
      );
    },
    // A diagram, a Task view or an html block where it is a page is drawn (`richBlockOf`); other code is coloured when its language is known.
    pre: ({ node, children }) => <DocPreBlock node={node} deferMedia={deferMedia}>{children}</DocPreBlock>,
  };

  if (!enableDocReading) return base;

  return {
    ...base,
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
    td: DocTableCell,
    th: DocTableHeader,
  };
}

const COMPONENTS = createComponents(false, false);
const DEFERRED_MEDIA_COMPONENTS = createComponents(true, false);
const DOC_COMPONENTS = createComponents(false, true);
const DEFERRED_DOC_COMPONENTS = createComponents(true, true);

export const Markdown = memo(function Markdown({
  text,
  breaks = true,
  tldr = false,
  deferMedia = false,
  deferBlocks = false,
  chat = false,
  knownChannels,
  myHandle,
  mentions,
  docReading,
  htmlBlocks = docReading !== undefined,
  codeFold,
}: {
  readonly text: string;
  readonly breaks?: boolean;
  /** Highlight the summary of a message that starts with a TL;DR line. */
  readonly tldr?: boolean;
  /** Message-like text (a message, a request): whole lines of attached pictures show as a row of thumbnails. */
  readonly chat?: boolean;
  /**
   * Attachment images as click-to-preview links, so a list of many requests does not fetch every picture at once.
   * Wherever a reader decides on a request they show; `tests/markdownRichBlocks.test.ts` names the lists that pass this.
   */
  readonly deferMedia?: boolean;
  /**
   * For lists of many texts in little room (Board cards, Activity rows): diagrams and Task views show as buttons that
   * draw them, so the list loads no frames and reads no Tasks until asked. Every other place draws them:
   * `tests/markdownRichBlocks.test.ts` names the places that pass this.
   */
  readonly deferBlocks?: boolean;
  readonly knownChannels?: ReadonlySet<string> | undefined;
  /** Signed-in viewer's handle (case-insensitive), for resolving `dm:<a>+<b>:<seq>` references; defaults to `PierRefsContext` or `mentions.myHandle`. */
  readonly myHandle?: string | undefined;
  /** Validated `@handle` mentions counted by the server for a message body; omitted outside message streams. */
  readonly mentions?: MarkdownMentionOptions | undefined;
  /** Optional Doc reading enhancements: heading anchors, section copy buttons, block targeting, and inline comment badges. */
  readonly docReading?: DocReadingOptions | undefined;
  /**
   * Its `html` blocks are pages: a Doc's text wherever it is shown (implied by `docReading`), and a question's detail on
   * its card. No message's are (DESIGN.md §4.3): `tests/markdownRichBlocks.test.ts` names the places that pass this.
   */
  readonly htmlBlocks?: boolean;
  /** Given for a message's body: its long blocks of code fold until opened (T-321). Elsewhere they show whole. */
  readonly codeFold?: CodeFold | undefined;
}) {
  const refsContext = useContext(PierRefsContext);
  const activeChannels = knownChannels ?? refsContext?.knownChannels;
  const activeMyHandle = myHandle ?? mentions?.myHandle ?? refsContext?.myHandle;
  const mentionActors = mentions?.actors;
  const everyone = mentions?.everyone !== undefined;
  const mentionedHandles = useMemo(
    () => (mentionActors === undefined || !everyone ? mentionActors : new Set([...mentionActors.keys(), MENTION_ALL])),
    [mentionActors, everyone],
  );
  // Messages are written by people and by agents that read the web. HTML in a
  // message is never run: no plugin here parses it, it is shown as the text it is
  // (an agent that writes about a <div> means the word), and what Markdown
  // itself produces is sanitized on top.
  const remarkPlugins = useMemo(() => {
    const refsPlugin =
      activeChannels === undefined && activeMyHandle === undefined && mentionedHandles === undefined
        ? pierRefs
        : ([pierRefs, { knownChannels: activeChannels, myHandle: activeMyHandle, mentionedHandles }] as const);
    return [remarkGfm, autolinkEnd, refsPlugin, ...(breaks ? [remarkBreaks] : []), ...(tldr ? [highlightTldr] : [])];
  }, [breaks, tldr, activeChannels, activeMyHandle, mentionedHandles]);
  const scope = useMemo(() => createAttachmentScope(), [text, breaks]);
  const docPlugin = docReading?.scope.plugin;
  const grouped = useContext(PaintGroupsContext) && chat;
  const rehypePlugins = useMemo(
    () => [
      htmlAsText, rehypeSanitize, scope.plugin,
      ...(chat && !deferMedia ? [groupMessageAttachments] : []),
      ...(docPlugin === undefined ? [] : [docPlugin]),
      ...(grouped ? [paintGroups] : []),
    ],
    [scope, docPlugin, chat, deferMedia, grouped],
  );
  const blocks = useMemo(() => ({ htmlBlocks, defer: deferBlocks }), [htmlBlocks, deferBlocks]);
  const components =
    docReading === undefined
      ? deferMedia
        ? DEFERRED_MEDIA_COMPONENTS
        : COMPONENTS
      : deferMedia
        ? DEFERRED_DOC_COMPONENTS
        : DOC_COMPONENTS;
  return (
    <MarkdownAttachmentContext value={scope}>
      <MarkdownMentionsContext value={mentions}>
        <MarkdownViewerHandleContext value={activeMyHandle}>
          <DocReadingContext value={docReading}>
            <RichBlocksContext value={blocks}>
            <CodeFoldContext value={codeFold}>
            <div className="markdown">
              <ReactMarkdown
                remarkPlugins={remarkPlugins as Parameters<typeof ReactMarkdown>[0]["remarkPlugins"]}
                rehypePlugins={rehypePlugins}
                components={components}
              >
                {text}
              </ReactMarkdown>
            </div>
            </CodeFoldContext>
            </RichBlocksContext>
          </DocReadingContext>
        </MarkdownViewerHandleContext>
      </MarkdownMentionsContext>
    </MarkdownAttachmentContext>
  );
});
