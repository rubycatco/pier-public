import { useQuery } from "@tanstack/react-query";
import { createContext, useContext, useEffect } from "react";

import { Check, PictureInPicture2 } from "lucide-react";
import { sameChat, streamAddress, type ChatAddress, type KeptChat } from "../messages/keptChat.ts";
import type { Timeline } from "../messages/timeline.ts";
import { openTimeline, timelineKey } from "../messages/timelineStore.ts";
import { useCompactViewport, useSession } from "./session.ts";
import { OUTLINE_BUTTON, PRESSED_BUTTON } from "./bits.tsx";
import { Tip } from "./kit.tsx";

export const KeepOpenContext = createContext<{
  chat: KeptChat | undefined;
  change(chat?: KeptChat): void;
} | null>(null);

/** A new DM and an empty thread acquire their immutable ids on the first send. */
export function useKeepChatIdentity(parent: string, parentId?: string, seq?: number, threadId?: string) {
  const control = useContext(KeepOpenContext);
  useEffect(() => {
    const chat = control?.chat;
    if (!chat || !parentId || !sameChat(chat, { parent, parentId, seq })) return;
    if (!chat.threadId && (!chat.parentId || threadId)) control.change({ ...chat, parentId, threadId });
  }, [control, parent, parentId, seq, threadId]);
}

const keptLabel = (kept: boolean) =>
  kept ? "Stop keeping this chat open" : "Keep this chat open in a corner while you go to other pages";

/** Not offered on a phone (T-870), where the kept chat is not shown either. */
export function KeepOpenButton({ address }: { address: ChatAddress }) {
  const control = useContext(KeepOpenContext);
  const phone = useCompactViewport();
  if (!control || phone) return null;
  const kept = control.chat !== undefined && sameChat(control.chat, address);
  const label = keptLabel(kept);
  // An icon, as in the panes' headers; what it does is said at once on hover (T-1193: "Keep open" alone said too little).
  return (
    <Tip label={label}>
      <button
        type="button" aria-label={label} aria-pressed={kept} data-keep-chat
        onClick={() => control.change(kept ? undefined : { ...address, minimized: false })}
        className={`${kept ? PRESSED_BUTTON : OUTLINE_BUTTON} shrink-0 px-1.5`}
      >
        {kept ? <Check aria-hidden="true" className="size-4 shrink-0" /> : <PictureInPicture2 aria-hidden="true" className="size-4 shrink-0" />}
      </button>
    </Tip>
  );
}

/** A detail's header belongs to the surrounding panel. Observe the stream it already opened. */
function useDetailAddress(target: string): ChatAddress | undefined {
  const { api } = useSession();
  const { data } = useQuery<Timeline>({
    queryKey: timelineKey(target), queryFn: () => openTimeline(api, target), enabled: false, gcTime: 0,
  });
  const chat = data?.conversation;
  if (data && !chat && target.startsWith("@")) return { parent: target };
  if (!chat || !["channel", "private", "dm", "thread"].includes(chat.kind)) return undefined;
  return streamAddress(chat);
}

export function KeepDetailOpen({ target }: { target: string }) {
  const address = useDetailAddress(target);
  return address === undefined ? null : <KeepOpenButton address={address} />;
}
