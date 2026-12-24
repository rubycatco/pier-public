import type { TestActor } from "../../packages/server/src/db/testing.ts";
import { appendMessage } from "../../packages/server/src/messages/appendMessage.ts";
import { ASKS_KEY } from "../../packages/server/src/obligations/owedBy.ts";
import { foremostAsk, openAsksOf, WAITING_NOTE_KEY, WAITING_ON_KEY } from "../../packages/server/src/tasks/asks.ts";
import { keepWhatWasAsked } from "../../packages/server/src/tasks/severalAsks.ts";
import type { TaskAskDto, TaskDto, TaskResponse } from "../../packages/shared/src/protocol/index.ts";
import type { WebStack } from "./stack.ts";

interface Beside extends Partial<Pick<TaskAskDto, "waiting_options" | "waiting_questions">> {
  readonly of: Pick<TestActor, "id" | "handle">;
  readonly on: "answer" | "approval";
  readonly note: string;
}

/**
 * Has the Task ask one thing more beside what it asks already, stored as in `packages/server/src/tasks/severalAsks.scenarios.ts`:
 * no command asks a second one yet (T-1155). The page is not told, so have it read the Task again.
 */
export async function askBeside({ api, database: { db }, workspace: { agent, owner } }: WebStack, task: TaskDto, { of, on, note, ...offered }: Beside): Promise<TaskDto> {
  const open = async () => (await openAsksOf(db, [task.id])).get(task.id) ?? [];
  const before = await open();
  await db.transaction(async (tx) => {
    await appendMessage(tx, {
      conversationId: task.workroom_conversation_id, senderId: agent.id, kind: "event", wakeDepth: 0, countsUnread: true, breaksFreshness: false,
      content: `also waits for ${of.id === owner.id ? `a person's ${on}` : `an ${on}`} from @${of.handle}: ${note}`,
      metadata: { ...offered, [ASKS_KEY]: of.id, [WAITING_ON_KEY]: on, [WAITING_NOTE_KEY]: note },
    });
    await keepWhatWasAsked(tx, before);
  });
  const names = foremostAsk(await open())!;
  // In SQL: the browser suites do not import a query builder.
  await (db as unknown as { readonly $client: { query(text: string, params: unknown[]): Promise<unknown> } }).$client.query(
    "UPDATE tasks SET waiting_on = $1, waiting_note = $2, waiting_for_id = $3, waiting_event_id = $4 WHERE id = $5",
    [names.on, names.note, names.askedId, names.eventId, task.id],
  );
  return (await api<TaskResponse>("GET", `/api/tasks/${task.ref}`)).task;
}
