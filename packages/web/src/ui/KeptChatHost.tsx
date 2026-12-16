import { useCallback, useMemo, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { alreadyShown, chatKey, chatView, loadKeptChat, saveKeptChat, type KeptChat } from "../messages/keptChat.ts";
import { hashForTarget } from "../routes.ts";
import { Conversation } from "./Conversation.tsx";
import { KeepOpenContext } from "./KeepOpen.tsx";
import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { ChatCoverContext, PaneContext, usePane, type ChatCover, type WorkspacePane } from "./PaneContext.ts";
import { SaveAllowedContext } from "./savedActions.ts";
import { useChannels, useCompactViewport, useLookOnRefresh, useSession } from "./session.ts";
import { TaskSidebarContext } from "./TaskLink.tsx";
import { Thread } from "./Thread.tsx";

const ChatWindow = createLazyComponent(async () => (await import("./KeptChatWindow.tsx")).KeptChatWindow);

/** A thread in the window needs its root message and replies, without a second subscription to its parent stream. */
function ChatBody({ chat }: { chat: KeptChat }) {
  // A first DM send resolves its id without discarding the mounted editor or the phone's Back entry.
  const [target] = useState(() => chatKey(chat));
  const { show, inspect } = usePane();
  const { parent, unavailable } = chatView(chat, useChannels().data?.channels);
  // A standalone detail keeps using its UUID for both the query and its existing draft.
  useLookOnRefresh(chat.seq !== undefined && Boolean(chat.parentId && chat.between));
  if (chat.seq === undefined || !chat.parentId) return <Conversation target={target} asDetail />;
  return (
    <SaveAllowedContext value={!chat.between}>
      <TaskSidebarContext value={(ref, trigger) => show(hashForTarget(ref), trigger)}>
        <Thread
          channel={parent} channelId={chat.parentId} seq={chat.seq} isDm={parent.startsWith("@") || Boolean(chat.between)}
          channelArchived={unavailable} lookOn={chat.between} keepListFocus onDebug={chat.between ? undefined : inspect}
        />
      </TaskSidebarContext>
    </SaveAllowedContext>
  );
}

/** Keeping the host outside the route also keeps the window outside the side panel's light-dismiss handler. */
export function KeptChatHost({ hash, pane, children }: { hash: string; pane: WorkspacePane; children: ReactNode }) {
  const { me } = useSession();
  const [chat, setChat] = useState(() => loadKeptChat(me.id));
  const [cover, setCover] = useState<ChatCover>("none");
  const channels = useChannels().data?.channels;
  const change = useCallback((next?: KeptChat) => {
    saveKeptChat(me.id, next);
    setChat(next);
  }, [me.id]);
  const control = useMemo(() => ({ chat, change }), [chat, change]);
  const windowKey = chat && (chat.seq === undefined && chat.parent.startsWith("@") ? chat.parent : chatKey(chat));
  // A phone shows no kept chat (T-870); what was kept stays saved and comes back on a wider screen.
  const phone = useCompactViewport();
  const visible = chat && !phone && !alreadyShown(chat, hash, channels);
  return (
    <KeepOpenContext value={control}>
      <ChatCoverContext value={visible ? cover : "none"}>{children}</ChatCoverContext>
      {visible && createPortal(
        <PaneContext value={pane}>
          <div className="fixed right-4 bottom-16 z-40 max-w-[calc(100vw-2rem)] rounded-lg bg-white dark:bg-ink-900">
            <LazySlot resetKey={windowKey ?? ""} label="this chat">
              <ChatWindow key={windowKey} chat={chat} change={change} setCover={setCover}>
                <ChatBody chat={chat} />
              </ChatWindow>
            </LazySlot>
          </div>
        </PaneContext>,
        document.body,
      )}
    </KeepOpenContext>
  );
}
