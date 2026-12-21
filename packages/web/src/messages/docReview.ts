import type { MessageDto } from "@pier/shared/protocol";

/** The server knows where its own instructions start. Never infer this from a message's wording. */
export function messageText(message: Pick<MessageDto, "content" | "doc_review">): string {
  return message.content.slice(0, message.doc_review?.end);
}
