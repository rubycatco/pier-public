import { createLazyComponent, LazySlot } from "./LazySlot.tsx";
import { useRuns } from "./session.ts";
import { Wakes } from "./Wakes.tsx";

// Loads where something was started, which is in few conversations: it takes no room in the first load.
const LazyBackgroundStrip = createLazyComponent(async () => (await import("./BackgroundStrip.tsx")).BackgroundStrip);
const LazyEditingStrip = createLazyComponent(async () => (await import("./EditingStrip.tsx")).EditingStrip);
// Models discussing a message in its thread (T-1231): rarer still.
const LazyDiscussionStrip = createLazyComponent(async () => (await import("./DiscussionStrip.tsx")).DiscussionStrip);

/** What goes on in a conversation without being said there, above the box to write in: each is a folded line, or nothing. */
export function AboveComposer({ conversationId, target, readOnly }: {
  readonly conversationId: string | undefined;
  readonly target: string;
  readonly readOnly: boolean;
}) {
  const { background, panels, runs } = useRuns().data ?? {};
  // A direct conversation exists from its first message: before that, nobody comes back to it or started anything in it.
  if (conversationId === undefined) return null;
  return (
    <>
      {runs?.some((run) => run.editing !== undefined && run.conversation?.id === conversationId) === true && (
        <LazySlot resetKey={conversationId} quiet>
          <LazyEditingStrip conversationId={conversationId} />
        </LazySlot>
      )}
      {background?.some((process) => process.conversation_id === conversationId) === true && (
        <LazySlot resetKey={conversationId} quiet>
          <LazyBackgroundStrip conversationId={conversationId} />
        </LazySlot>
      )}
      {panels?.some((run) => run.kind === "discuss" && run.conversation?.id === conversationId) === true && (
        <LazySlot resetKey={conversationId} quiet>
          <LazyDiscussionStrip conversationId={conversationId} />
        </LazySlot>
      )}
      {!readOnly && <Wakes target={target} />}
    </>
  );
}
