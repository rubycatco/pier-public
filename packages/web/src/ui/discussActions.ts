/**
 * `Discuss with models` in the "⋯" menu of a message at the top of a channel (T-1231): starts a blind discussion of it
 * by isolated models (`POST /api/conversations/:target/discuss`, T-1229) and opens its thread, where the discussion
 * shows while it runs and its card lands when it ends.
 */

import { useQueryClient } from "@tanstack/react-query";
import { createContext, useContext } from "react";

import type { MessageDto } from "@pier/shared/protocol";

import { discussStartedNote, discussTarget, panelRequestKey } from "../panels/livePanels.ts";
import { navigateHash } from "../routes.ts";
import { type MenuAction, reportFailure, toasts } from "./kit.tsx";
import { messageOf, useSession } from "./session.ts";

/** A channel whose messages can be discussed: given only around the list of a live channel's own messages. */
export interface DiscussScope {
  /** `#general`. */
  readonly channel: string;
  /** Where the thread under message `seq` opens beside the channel. */
  threadHref(seq: number): string | undefined;
  /** Models are discussing message `seq` already: one discussion of a message runs at a time. */
  discussing(seq: number): boolean;
}

export const DiscussContext = createContext<DiscussScope | undefined>(undefined);

export function useDiscussActions(message: Pick<MessageDto, "kind" | "conv_seq">): MenuAction[] {
  const scope = useContext(DiscussContext);
  const { api } = useSession();
  const queries = useQueryClient();
  const target = discussTarget(scope?.channel, message);
  if (scope === undefined || target === undefined || scope.discussing(message.conv_seq)) return [];
  const start = async (): Promise<void> => {
    try {
      const { panel } = await api.discuss(target, { idempotency_key: panelRequestKey() });
      void queries.invalidateQueries({ queryKey: ["runs"] });
      const href = scope.threadHref(message.conv_seq);
      if (href !== undefined) navigateHash(href, "push");
      toasts.add({ title: `Discussing ${target}`, description: discussStartedNote(panel.models), timeout: 5000 });
    } catch (failure) {
      reportFailure("Could not start the discussion", messageOf(failure));
    }
  };
  return [{ label: "Discuss with models", onSelect: () => void start() }];
}
