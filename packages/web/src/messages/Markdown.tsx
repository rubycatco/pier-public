import { createContext, memo, Suspense, useContext, useMemo, useState, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";

import { MENTION_ALL } from "@pier/shared/protocol";
import { Icon, OUTLINE_BUTTON, REF_STUB, SEGMENT_GROUP, segmentClass } from "@pier/design/bits";

import { fingerTriggerTitle } from "../agents/fingerCard.ts";
import type { DocHeading, DocReadingScope } from "../docs/toc.ts";
import { internalHashFromHref } from "../routes.ts";
import { AttachmentImage, AttachmentLink, isAttachmentPath, MarkdownAttachmentContext } from "../ui/Attachments.tsx";
import { MemberFingerPopover } from "../ui/MemberFingerCard.tsx";
import { RefPreviewLink } from "../ui/RefPreviewCard.tsx";
import { RefParts } from "../ui/RefStub.tsx";
import { createLazyComponent, LazySlot } from "../ui/LazySlot.tsx";
import { PlaceLink } from "../ui/TaskLink.tsx";
import { Avatar } from "../ui/Avatar.tsx";
import { CodeBlock, CodeFoldContext, type CodeFold } from "./CodeBlock.tsx";
import { Diagram } from "./Diagram.tsx";
import { writtenText } from "./asWritten.ts";
import { autolinkEnd } from "./autolinkEnd.ts";
import { codeBlockInfo } from "./codeBlock.ts";
import type { MarkdownNode } from "./diagram.ts";
import { htmlAsText } from "./htmlAsText.ts";
import { attachmentFilename, createAttachmentScope, type HastNode } from "./imagePreview.ts";
import { everyoneMentionTitle, pierRefs, pierRefTag, type EveryoneMention, type MentionedActor } from "./pierRefs.ts";
import { breakBeforeRefs } from "./refBreaks.ts";
import { groupMessageAttachments } from "./messageAttachments.ts";
import { PaintGroupsContext, paintGroups } from "./paintGroups.ts";
import { refPreviewTarget } from "./refPreview.ts";
import { RICH_BLOCK_LABEL, richBlockOf, type RichBlock } from "./richBlock.ts";
import { endInYouDot, highlightRequest } from "./requestLead.ts";
import { highlightTldr } from "./tldrFold.ts";

/** Inline trigger pill for a valid `@handle` mention of another actor in message prose. */
export const INLINE_MENTION_LINK =
  "inline-flex max-w-full cursor-pointer items-baseline rounded bg-sky-50 px-1 py-px font-sans leading-[1.35] font-medium break-all text-sky-800 no-underline ring-1 ring-sky-700/20 ring-inset outline-focus transition-colors hover:bg-sky-100 hover:text-sky-950 hover:ring-sky-700/35 focus-visible:outline-offset-1 dark:bg-sky-950/65 dark:text-sky-200 dark:ring-sky-400/30 dark:hover:bg-sky-900/70 dark:hover:text-sky-100 dark:hover:ring-sky-400/50";

/** Inline button for a valid `@handle` mention of the signed-in reader, in the red of what is meant for them. */
export const INLINE_MENTION_SELF =
  "inline-flex max-w-full cursor-pointer items-baseline rounded font-sans leading-[1.35] font-semibold break-all text-you no-underline outline-focus hover:underline focus-visible:outline-offset-1";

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

/**
 * What a Doc's text is drawn from. A new one parses the text again, so what only marks a place in it for a moment is
 * told to the marked blocks apart from this (`DocMarksContext`, ui/DocMarkdown.tsx).
 */
export interface DocReadingOptions {
  readonly scope: DocReadingScope;
  readonly components: Components;
  readonly omittedLeadingH1Slug?: string | null | undefined;
  /** Undefined for a Doc that is not there yet: no address leads to it, nor to a part of it. */
  readonly onCopySectionLink: ((heading: DocHeading) => void) | undefined;
  /** The section shown alone, and how to show another one so (T-1724). */
  readonly onlySlug?: string | undefined;
  onShowOnly(heading: DocHeading): void;
  onSelectComment(commentNumber: number): void;
}

export const DocReadingContext = createContext<DocReadingOptions | undefined>(undefined);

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
  const drawn = <LazyRichBlockView block={block} code={code} />;
  return (
    <LazySlot resetKey={block.source} fallback={code}>
      {block.kind === "html" ? <Suspense fallback={<HtmlBlockToCome code={code} />}>{drawn}</Suspense> : drawn}
    </LazySlot>
  );
}

/** An html block's source in the room its page will take (`HtmlBlock`), so that nothing moves when it comes and a request is measured with it (T-2051). */
function HtmlBlockToCome({ code }: { readonly code: ReactNode }) {
  return (
    <figure className="html-block">
      <div className={`${SEGMENT_GROUP} invisible mb-1.5`} aria-hidden="true">
        <span data-label="Preview" className={`html-block-mode ${segmentClass(true)}`} />
      </div>
      <div className="html-block-frame">{code}</div>
    </figure>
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

export function MarkdownPreBlock({
  node,
  deferMedia,
  children,
}: {
  readonly node: MarkdownNode | undefined;
  readonly deferMedia: boolean;
  readonly children: ReactNode;
}) {
  const blocks = useContext(RichBlocksContext);
  const info = deferMedia ? undefined : codeBlockInfo(node);
  const code = info === undefined ? <pre>{children}</pre> : <CodeBlock info={info} />;
  const rich = richBlockOf(node, blocks);
  if (rich === undefined) return code;
  return blocks.defer ? <DeferredRichBlock block={rich} code={code} /> : <ShownRichBlock block={rich} code={code} />;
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
      const parts = <RefParts text={label!} viewer={viewerHandle} />;
      return target === undefined ? (
        <PlaceLink href={(internalHash ?? href)!} data-pier-ref={refTag.ref} className={REF_STUB}>
          {parts}
        </PlaceLink>
      ) : (
        <RefPreviewLink href={(internalHash ?? href)!} pierRef={refTag.ref} target={target} className={REF_STUB}>
          {parts}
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

function createComponents(deferMedia: boolean): Components {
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
    pre: ({ node, children }) => <MarkdownPreBlock node={node} deferMedia={deferMedia}>{children}</MarkdownPreBlock>,
  };

  return base;
}

const COMPONENTS = createComponents(false);
const DEFERRED_MEDIA_COMPONENTS = createComponents(true);

export const Markdown = memo(function Markdown({
  text,
  breaks = true,
  tldr = false,
  requestLead = false,
  youDot = false,
  deferMedia = false,
  deferBlocks = false,
  chat = false,
  asWritten = false,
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
  /** For a request without a separate question: a short opening sentence takes the title face. */
  readonly requestLead?: boolean;
  /** End what is asked in the red dot: only while it waits on the reader now, and nothing beside it is red (UI_KIT.md). */
  readonly youDot?: boolean;
  /** Message-like text (a message, a request): whole lines of attached pictures show as a row of thumbnails. */
  readonly chat?: boolean;
  /**
   * Every word of the text as it was written, with its marks and the addresses of its links: for what the reader
   * approves (`RequestText`), where nothing may be left out (messages/asWritten.ts).
   */
  readonly asWritten?: boolean;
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
    const syntax = asWritten ? [[writtenText, { text, media: !deferMedia }] as const] : [remarkGfm, autolinkEnd];
    return [...syntax, refsPlugin, ...(breaks && !asWritten ? [remarkBreaks] : []), ...(requestLead ? [highlightRequest] : tldr ? [highlightTldr] : [])];
  }, [asWritten && text, asWritten, deferMedia, breaks, tldr, requestLead, activeChannels, activeMyHandle, mentionedHandles]);
  const scope = useMemo(() => createAttachmentScope(asWritten), [text, breaks, asWritten]);
  const docPlugin = docReading?.scope.plugin;
  const grouped = useContext(PaintGroupsContext) && chat;
  const rehypePlugins = useMemo(
    () => [
      htmlAsText, rehypeSanitize, breakBeforeRefs, scope.plugin,
      ...(youDot ? [endInYouDot] : []),
      ...(chat && !deferMedia ? [groupMessageAttachments] : []),
      ...(docPlugin === undefined ? [] : [docPlugin]),
      ...(grouped ? [paintGroups] : []),
    ],
    [scope, docPlugin, chat, deferMedia, grouped, youDot],
  );
  const blocks = useMemo(() => ({ htmlBlocks, defer: deferBlocks }), [htmlBlocks, deferBlocks]);
  const base = deferMedia ? DEFERRED_MEDIA_COMPONENTS : COMPONENTS;
  const docComponents = docReading?.components;
  const components = useMemo<Components>(() => {
    if (docComponents) return { ...base, ...docComponents };
    if (!text.includes("> From D-")) return base;
    return {
      ...base,
      blockquote: ({ node, children }) => (
        <blockquote onClick={(event) => {
          if (event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          const link = (event.target as Element).closest("a");
          if (!link || link.hash !== event.currentTarget.querySelector("a")?.hash) return;
          const source = text.slice(node?.position?.start.offset, node?.position?.end.offset);
          if (!source.startsWith("> From D-")) return;
          const href = link.hash;
          requestAnimationFrame(() => void import("../docs/passageLink.ts").then(({ followPassage }) => followPassage(source, href)));
        }}>{children}</blockquote>
      ),
    };
  }, [base, text, docComponents]);
  return (
    <MarkdownAttachmentContext value={scope}>
      <MarkdownMentionsContext value={mentions}>
        <MarkdownViewerHandleContext value={activeMyHandle}>
          <DocReadingContext value={docReading}>
            <RichBlocksContext value={blocks}>
            <CodeFoldContext value={codeFold}>
            <div data-as-written={asWritten || undefined} className={requestLead ? "markdown ask-note" : "markdown"}>
              <ReactMarkdown
                remarkPlugins={remarkPlugins as Parameters<typeof ReactMarkdown>[0]["remarkPlugins"]}
                rehypePlugins={rehypePlugins}
                components={components}
              >
                {asWritten ? "" : text}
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
