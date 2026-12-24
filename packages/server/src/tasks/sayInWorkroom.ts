import type { MessageDto } from "@pier/shared/protocol";

import type { Actor } from "../auth/tokens.ts";
import type { DbTx } from "../db/client.ts";
import { appendMessage } from "../messages/appendMessage.ts";
import { toMessageDto } from "../messages/queries.ts";
import { enqueueMessagePush } from "../push/queue.ts";
import { WAKES_ASSIGNEE } from "../runs/wake.ts";

/**
 * Says something in a Task's workroom as part of what is done to the Task: its brief, or what is asked when
 * it is reopened. A message like any other, except that with `wakesAssignee` whoever has the Task hears of it
 * as of what happens to the Task (obligations/owedBy.ts). The caller holds the Task's Run live, if a Run is asking.
 */
export async function sayInWorkroom(
  tx: DbTx,
  speaker: Actor,
  workroomId: string,
  content: string,
  options: { readonly mentions: readonly string[]; readonly wakesAssignee: boolean; readonly wakeDepth: number },
): Promise<MessageDto> {
  const stored = await appendMessage(tx, {
    conversationId: workroomId,
    senderId: speaker.id,
    kind: "chat",
    content,
    mentions: [...options.mentions],
    metadata: options.wakesAssignee ? WAKES_ASSIGNEE : {},
    wakeDepth: options.wakeDepth,
    countsUnread: true,
    breaksFreshness: true,
  });
  // Callers make those it names follow the workroom first, which decides whether it needs them (docs/DESIGN.md §4.7).
  await enqueueMessagePush(tx, stored);
  return toMessageDto({ ...stored, senderHandle: speaker.handle });
}
