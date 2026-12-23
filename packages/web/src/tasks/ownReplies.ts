import type { Api } from "../api/client.ts";

/** How a reply sent from this page stands. One the server refused leaves nothing behind. */
export type OwnReply = "sending" | "sent";

/**
 * The requests this page answered, decided or put off, by what the server is told of them: the event that asked, or
 * the message. When a request leaves Decisions, this tells the reader's own reply from anything else that ended it.
 */
export interface OwnReplies {
  get(request: string | null | undefined): OwnReply | undefined;
  subscribe(notify: () => void): () => void;
  /** Chosen anew, as after it was put off and brought back: an earlier reply no longer counts. */
  forgetSent(request: string | null): void;
  /** The same API, noting each reply sent through it, wherever on the page it is sent from. */
  note(api: Api): Api;
}

export function createOwnReplies(): OwnReplies {
  const replies = new Map<string, OwnReply>();
  const listeners = new Set<() => void>();
  const set = (request: string, reply: OwnReply | undefined) => {
    if (reply === undefined) replies.delete(request);
    else replies.set(request, reply);
    for (const notify of listeners) notify();
  };
  const during = async <T>(request: string | null | undefined, sending: Promise<T>): Promise<T> => {
    if (request == null) return sending;
    set(request, "sending");
    try {
      const response = await sending;
      set(request, "sent");
      return response;
    } catch (error) {
      set(request, undefined);
      throw error;
    }
  };
  return {
    get: (request) => (request == null ? undefined : replies.get(request)),
    subscribe(notify) {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    forgetSent(request) {
      if (request !== null && replies.get(request) === "sent") set(request, undefined);
    },
    note: (api) => ({
      ...api,
      answerTask: (ref, body) => during(body.waiting_event_id, api.answerTask(ref, body)),
      decideTask: (ref, verb, body) => during(body.waiting_event_id, api.decideTask(ref, verb, body)),
      decideRequest: (messageId, verb, body) => during(messageId, api.decideRequest(messageId, verb, body)),
      setLater: (conversationId, body) => during(body.waiting_event_id, api.setLater(conversationId, body)),
    }),
  };
}
