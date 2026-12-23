import { isAttachmentPath, type HastNode } from "./imagePreview.ts";

interface Element extends HastNode {
  tagName: string;
  properties?: HastNode["properties"] & { className?: string[]; dataFileCard?: boolean };
  children: HastNode[];
}

/** What an attachment on this server shows as. */
export function media(node: HastNode): "image" | "file" | undefined {
  if (node.type !== "element") return;
  const { src, href } = node.properties ?? {};
  if (node.tagName === "img" && typeof src === "string" && isAttachmentPath(src)) return "image";
  if (node.tagName === "a" && typeof href === "string" && isAttachmentPath(href) &&
      node.children?.every((child) => child.type === "text")) return "file";
}

function imageRows(images: HastNode[]): Element[] {
  const rows: Element[] = [];
  // Keep four screenshots in two pairs, including at the end of a longer series.
  for (let start = 0; start < images.length;) {
    const count = images.length - start === 4 ? 2 : 3;
    rows.push({
      type: "element",
      tagName: "span",
      properties: { className: images.length > 3 ? ["chat-images", "chat-images-row"] : ["chat-images"] },
      children: images.slice(start, start + count),
    });
    start += count;
  }
  return rows;
}

// Markdown separates images with a blank line into distinct paragraphs, often with a newline node between them.
function joinImageParagraphs(nodes: Element[]): Element[] {
  const result: Element[] = [];
  let previous: Element | undefined;
  for (const node of nodes) {
    if (node.type === "text" && !node.value?.trim()) {
      result.push(node);
      continue;
    }
    const imagesOnly = node.tagName === "p" && node.children.some(media) && node.children.every((part) =>
      media(part) === "image" || part.tagName === "br" || (part.type === "text" && !part.value?.trim()));
    if (imagesOnly && previous) {
      previous.children.push(...node.children);
    } else {
      result.push(node);
      previous = imagesOnly ? node : undefined;
    }
  }
  return result;
}

/**
 * Only group complete lines of local attachments in a message. Keep captions, links in prose,
 * lists and quotes in place. Reuse the sanitized image nodes so the preview keeps its reading order.
 */
export function groupMessageAttachments() {
  return (tree: { children: Element[] }): void => {
    tree.children = joinImageParagraphs(tree.children);
    for (const paragraph of tree.children) {
      if (paragraph.tagName !== "p" || !paragraph.children.some(media)) continue;
      const out: HastNode[] = [];
      let images: HastNode[] = [];
      let start = 0;
      let lastWasMedia = false;
      const flush = () => {
        out.push(...imageRows(images));
        images = [];
      };
      for (let i = 0; i <= paragraph.children.length; i++) {
        if (i < paragraph.children.length && paragraph.children[i]?.tagName !== "br") continue;
        const line = paragraph.children.slice(start, i);
        const parts = line.filter((node) => node.type !== "text" || node.value?.trim());
        const separator = paragraph.children[start - 1];
        start = i + 1;
        if (parts.length && parts.every(media)) {
          for (const part of parts) {
            if (media(part) === "image") images.push(part);
            else {
              flush();
              const file = part as Element;
              file.properties = { ...file.properties, dataFileCard: true };
              out.push(file);
            }
          }
          lastWasMedia = true;
        } else {
          flush();
          if (!lastWasMedia && separator) out.push(separator);
          out.push(...line);
          lastWasMedia = false;
        }
      }
      flush();
      paragraph.children = out;
    }
  };
}

export function attachmentType(filename: string): string {
  const extension = /\.([a-z0-9]{1,10})$/i.exec(filename)?.[1]?.toUpperCase();
  if (extension === "MD") return "Markdown";
  return extension ?? "File";
}
