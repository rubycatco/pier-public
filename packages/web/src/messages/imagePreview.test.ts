import { describe, expect, it } from "vitest";

import {
  attachmentFilename,
  collectAttachmentsFromTree,
  createAttachmentScope,
  exceededDragThreshold,
  galleryFor,
  isAttachmentPath,
  isDownloadClick,
  isPreviewableImageMime,
  stepPreviewIndex,
  zoomScrollTarget,
  type HastNode,
} from "./imagePreview.ts";

const ID_A = "11111111-1111-1111-1111-111111111111";
const ID_B = "22222222-2222-2222-2222-222222222222";
const ID_C = "33333333-3333-3333-3333-333333333333";
const ID_D = "44444444-4444-4444-4444-444444444444";

const img = (src: string, alt?: string): HastNode => ({
  type: "element",
  tagName: "img",
  properties: { src, ...(alt === undefined ? {} : { alt }) },
});

const link = (href: string, ...children: HastNode[]): HastNode => ({
  type: "element",
  tagName: "a",
  properties: { href },
  children,
});

const text = (value: string): HastNode => ({ type: "text", value });

describe("attachment paths and filenames", () => {
  it("accepts only local attachment paths with a valid UUID", () => {
    expect(isAttachmentPath(`/api/attachments/${ID_A}/shot.png`)).toBe(true);
    expect(isAttachmentPath(`/api/attachments/${ID_A}`)).toBe(true);
    expect(isAttachmentPath("https://example.com/shot.png")).toBe(false);
    expect(isAttachmentPath("/api/attachments/not-a-uuid/shot.png")).toBe(false);
    expect(isAttachmentPath(undefined)).toBe(false);
  });

  it("decodes the filename segment and falls back when none is present", () => {
    expect(attachmentFilename(`/api/attachments/${ID_A}/board%20wide%20(1).png`)).toBe("board wide (1).png");
    expect(attachmentFilename(`/api/attachments/${ID_A}/%E6%88%AA%E5%9B%BE.png`)).toBe("截图.png");
    expect(attachmentFilename(`/api/attachments/${ID_A}`, "diagram.svg")).toBe("diagram.svg");
    expect(attachmentFilename(`/api/attachments/${ID_A}/bad%ZZname.png`)).toBe("bad%ZZname.png");
  });
});

describe("previewable image MIME types", () => {
  it("allows raster formats and SVG (rendered safely inside <img>) and rejects non-images", () => {
    expect(isPreviewableImageMime("image/png")).toBe(true);
    expect(isPreviewableImageMime("image/jpeg; charset=binary")).toBe(true);
    expect(isPreviewableImageMime("IMAGE/SVG+XML")).toBe(true);
    expect(isPreviewableImageMime("image/webp")).toBe(true);
    expect(isPreviewableImageMime("image/avif")).toBe(true);
    expect(isPreviewableImageMime("image/gif")).toBe(true);

    expect(isPreviewableImageMime("application/pdf")).toBe(false);
    expect(isPreviewableImageMime("video/mp4")).toBe(false);
    expect(isPreviewableImageMime("text/html")).toBe(false);
    expect(isPreviewableImageMime("application/octet-stream")).toBe(false);
    expect(isPreviewableImageMime(undefined)).toBe(false);
  });
});

describe("click intent", () => {
  it("routes plain left-clicks to preview and Cmd/Ctrl/middle-clicks to direct download", () => {
    expect(isDownloadClick({ button: 0, metaKey: false, ctrlKey: false })).toBe(false);
    expect(isDownloadClick({ button: 0, metaKey: true, ctrlKey: false })).toBe(true);
    expect(isDownloadClick({ button: 0, metaKey: false, ctrlKey: true })).toBe(true);
    expect(isDownloadClick({ button: 1, metaKey: false, ctrlKey: false })).toBe(true);
    expect(isDownloadClick({ button: 2, metaKey: false, ctrlKey: false })).toBe(false);
  });
});

describe("Markdown attachment scoping and gallery construction", () => {
  it("orders inline attachment images in reading order, skips external URLs, and deduplicates wrapped [![img](att)](att)", () => {
    const first = img(`/api/attachments/${ID_A}/one.png`, "First screen");
    const external = img("https://example.com/pixel.png", "External");
    const wrappedInner = img(`/api/attachments/${ID_B}/two.svg`, "");
    const wrapped = link(`/api/attachments/${ID_B}/two.svg`, wrappedInner);
    const plainImageLink = link(`/api/attachments/${ID_C}/three.webp`, text("three.webp"));
    const pdfLink = link(`/api/attachments/${ID_D}/spec.pdf`, text("spec.pdf"));

    const tree: HastNode = {
      type: "root",
      children: [
        { type: "element", tagName: "p", children: [first, external, wrapped] },
        { type: "element", tagName: "p", children: [plainImageLink, pdfLink] },
      ],
    };

    const { entries, byNode } = collectAttachmentsFromTree(tree);
    expect(entries).toEqual([
      {
        occurrence: 0,
        kind: "img",
        path: `/api/attachments/${ID_A}/one.png`,
        filename: "one.png",
        alt: "First screen",
      },
      {
        occurrence: 1,
        kind: "img",
        path: `/api/attachments/${ID_B}/two.svg`,
        filename: "two.svg",
        alt: "two.svg",
      },
      {
        occurrence: 2,
        kind: "link",
        path: `/api/attachments/${ID_C}/three.webp`,
        filename: "three.webp",
        alt: "three.webp",
      },
      {
        occurrence: 3,
        kind: "link",
        path: `/api/attachments/${ID_D}/spec.pdf`,
        filename: "spec.pdf",
        alt: "spec.pdf",
      },
    ]);
    expect(byNode.get(first)).toBe(0);
    expect(byNode.get(wrappedInner)).toBe(1);
    expect(byNode.get(wrapped)).toBeUndefined();
    expect(byNode.get(plainImageLink)).toBe(2);
    expect(byNode.get(pdfLink)).toBe(3);

    // Before any plain link is fetched, clicking an inline image cycles only the inline images.
    expect(galleryFor(entries, 1, () => undefined)).toEqual({
      items: [
        { path: `/api/attachments/${ID_A}/one.png`, filename: "one.png", alt: "First screen" },
        { path: `/api/attachments/${ID_B}/two.svg`, filename: "two.svg", alt: "two.svg" },
      ],
      index: 1,
    });

    // Once `three.webp` has been fetched as `image/webp` and `spec.pdf` as `application/pdf`,
    // `three.webp` joins the gallery in document order while `spec.pdf` stays excluded.
    const mimes = new Map<string, string>([
      [`/api/attachments/${ID_C}/three.webp`, "image/webp"],
      [`/api/attachments/${ID_D}/spec.pdf`, "application/pdf"],
    ]);
    expect(galleryFor(entries, 2, (path) => mimes.get(path))).toEqual({
      items: [
        { path: `/api/attachments/${ID_A}/one.png`, filename: "one.png", alt: "First screen" },
        { path: `/api/attachments/${ID_B}/two.svg`, filename: "two.svg", alt: "two.svg" },
        { path: `/api/attachments/${ID_C}/three.webp`, filename: "three.webp", alt: "three.webp" },
      ],
      index: 2,
    });
  });

  it("distinguishes duplicate occurrences of the same attachment in one Doc and keeps separate Markdown scopes isolated", () => {
    const first = img(`/api/attachments/${ID_A}/same.png`, "Top");
    const second = img(`/api/attachments/${ID_A}/same.png`, "Bottom");
    const docTree: HastNode = { type: "root", children: [first, second] };

    const commentImg = img(`/api/attachments/${ID_B}/comment.png`, "In comment");
    const commentTree: HastNode = { type: "root", children: [commentImg] };

    const docScope = createAttachmentScope();
    const commentScope = createAttachmentScope();
    docScope.plugin()(docTree);
    commentScope.plugin()(commentTree);

    const secondResolved = docScope.resolveGallery(
      second,
      { path: `/api/attachments/${ID_A}/same.png`, filename: "same.png", alt: "Bottom" },
      () => "image/png",
    );
    expect(secondResolved.items).toHaveLength(2);
    expect(secondResolved.index).toBe(1);

    const commentResolved = commentScope.resolveGallery(
      commentImg,
      { path: `/api/attachments/${ID_B}/comment.png`, filename: "comment.png", alt: "In comment" },
      () => "image/png",
    );
    expect(commentResolved).toEqual({
      items: [{ path: `/api/attachments/${ID_B}/comment.png`, filename: "comment.png", alt: "In comment" }],
      index: 0,
    });
  });
});

describe("preview navigation and zoom arithmetic", () => {
  it("clamps ← / → steps to the bounds of the current group", () => {
    expect(stepPreviewIndex(0, 1, -1)).toBe(0);
    expect(stepPreviewIndex(0, 1, 1)).toBe(0);
    expect(stepPreviewIndex(0, 3, -1)).toBe(0);
    expect(stepPreviewIndex(0, 3, 1)).toBe(1);
    expect(stepPreviewIndex(1, 3, 1)).toBe(2);
    expect(stepPreviewIndex(2, 3, 1)).toBe(2);
    expect(stepPreviewIndex(2, 3, -1)).toBe(1);
  });

  it("separates clicks from pan drags and centers the clicked point when zooming to actual size", () => {
    expect(exceededDragThreshold(3, 3)).toBe(false);
    expect(exceededDragThreshold(4, 3)).toBe(true);

    expect(
      zoomScrollTarget({
        stageWidth: 1000,
        stageHeight: 800,
        imageLeft: 24,
        imageTop: 24,
        imageWidth: 2400,
        imageHeight: 1600,
        focusX: 0.5,
        focusY: 0.5,
      }),
    ).toEqual({ left: 724, top: 424 });

    // Clicking near the top-left corner clamps scroll offsets at zero instead of going negative.
    expect(
      zoomScrollTarget({
        stageWidth: 1000,
        stageHeight: 800,
        imageLeft: 24,
        imageTop: 24,
        imageWidth: 2400,
        imageHeight: 1600,
        focusX: 0.05,
        focusY: 0.05,
      }),
    ).toEqual({ left: 0, top: 0 });
  });
});
