/**
 * What a thread came to, for reading it under its message (T-1666; `ThreadConclusionDto`). Worked out on reading:
 *
 * 1. An answer is an agent's reply, a Task that ended and is not at work again, or a Task that waits for a person for
 *    what the report asks (as `isNewsOfTaskSql` has it). A person's words are what is to be answered, whoever reads.
 * 2. Of the answers, those since a person last spoke; while there is none, those of the last time there were.
 * 3. Of these, each agent's last reply and each Task's last report. When that says it is done, with a result, it takes
 *    the place of the replies before it, which were said on the way there. One canceled, or done with no words, does not.
 * 4. The newest `MAX_ANSWERS` of what is left.
 */

import { sql, type SQL } from "drizzle-orm";

import { summarizeThreadTopic, type ThreadAnswerDto, type ThreadConclusionDto } from "@pier/shared/protocol";

import { actors, messages, tasks } from "../db/schema.ts";
import { CONCLUSION_SOURCE_CHARS, conclusionLine } from "../messages/conclusionLine.ts";
import { reportPartsOf } from "../tasks/taskReports.ts";

const MAX_ANSWERS = 3;
/** What is kept of the person's last words: one line under the message, as a preview of a reply is. */
const ASKED_CHARS = 120;
const ASKED_SOURCE_CHARS = 1_000;

interface AnswerRow {
  readonly seq: number;
  readonly by: string;
  readonly at: string;
  readonly task_ref: string | null;
  readonly task_status: string | null;
  readonly content: string;
  readonly more: boolean;
}

/** What `threadConclusionSql` gives of one thread. */
export interface ConclusionRow {
  readonly answers: readonly AnswerRow[] | null;
  readonly asked: { readonly seq: number; readonly content: string } | null;
}

/**
 * A `ConclusionRow` as JSON, for the thread whose id is `threadId`. Goes over the thread's entries once, without their
 * text, and reads the text of the few it keeps.
 */
export function threadConclusionSql(threadId: SQL): SQL {
  return sql`(
    WITH said AS MATERIALIZED (
      SELECT m.id, m.conv_seq, a.handle, m.kind = 'chat' AND a.kind = 'human' AS by_person,
             m.kind = 'chat' AS is_reply, CASE WHEN m.kind = 'chat' THEN m.sender_id::text ELSE m.metadata->>'task_ref' END AS source,
             m.kind = 'projection' AND r.status = 'done' AND strpos(m.content, E'\n') > 0 AS has_result
        FROM ${messages} m
        JOIN ${actors} a ON a.id = m.sender_id
        LEFT JOIN ${tasks} r ON m.kind = 'projection' AND r.task_number = substring(m.metadata->>'task_ref' from 3)::bigint
       WHERE m.conversation_id = ${threadId}
         AND (m.kind = 'chat' OR (m.kind = 'projection' AND r.status = m.metadata->>'task_status'
           AND (r.status IN ('done', 'canceled') OR (r.status = 'waiting' AND r.waiting_event_id::text = m.metadata->>'waiting_event_id'))))
    ),
    round AS (
      SELECT * FROM said
       WHERE NOT by_person AND conv_seq > coalesce((SELECT max(conv_seq) FROM said
         WHERE by_person AND conv_seq < (SELECT max(conv_seq) FROM said WHERE NOT by_person)), 0)
    ),
    latest AS (SELECT DISTINCT ON (source) * FROM round ORDER BY source, conv_seq DESC),
    kept AS (
      SELECT * FROM latest
       WHERE NOT is_reply OR conv_seq > coalesce((SELECT max(conv_seq) FROM latest WHERE has_result), 0)
       ORDER BY conv_seq DESC LIMIT ${MAX_ANSWERS}
    )
    SELECT json_build_object(
      'answers', (SELECT json_agg(json_build_object(
          'seq', k.conv_seq, 'by', k.handle, 'at', to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
          'task_ref', CASE WHEN m.kind = 'projection' THEN m.metadata->>'task_ref' END, 'task_status', m.metadata->>'task_status',
          'content', left(m.content, ${CONCLUSION_SOURCE_CHARS}), 'more', char_length(m.content) > ${CONCLUSION_SOURCE_CHARS}
        ) ORDER BY k.conv_seq) FROM kept k JOIN ${messages} m ON m.id = k.id),
      'asked', (SELECT json_build_object('seq', m.conv_seq, 'content', left(m.content, ${ASKED_SOURCE_CHARS}))
        FROM said s JOIN ${messages} m ON m.id = s.id WHERE s.by_person ORDER BY s.conv_seq DESC LIMIT 1)
    )
  )`;
}

export function threadConclusionOf(row: ConclusionRow): ThreadConclusionDto | undefined {
  const answers = (row.answers ?? []).map(answerOf);
  const { asked } = row;
  if (answers.length === 0 && asked === null) return undefined;
  return {
    answers,
    ...(asked === null ? {} : { asked: { seq: asked.seq, line: summarizeThreadTopic(asked.content, ASKED_CHARS) ?? "" } }),
    pending: asked !== null && asked.seq > (answers.at(-1)?.seq ?? 0),
  };
}

function answerOf(row: AnswerRow): ThreadAnswerDto {
  const { seq, by, at, content, more } = row;
  const parts = row.task_ref === null ? undefined : reportPartsOf(row);
  if (parts === undefined) return { seq, by, at, ...conclusionLine(content, more) };
  const { title, detail, ...report } = parts;
  if (detail === "") return { seq, by, at, line: title, whole: true, report };
  // A report opens with one line that says it, whatever blank lines it leaves out. `No follow-up:` before it is for
  // the agent that closes the Task (tasks/answerTakenUp.ts).
  const [first = "", ...rest] = detail.replace(/^No follow-up\s*[:：]\s*/i, "").split("\n");
  const { line, whole } = conclusionLine(first, more);
  return { seq, by, at, line, whole: whole && rest.length === 0, report };
}
