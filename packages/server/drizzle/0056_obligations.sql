CREATE TABLE "obligations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"debtor_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"task_id" uuid,
	"cause_id" uuid NOT NULL,
	"cause_seq" bigint NOT NULL,
	"kind" text NOT NULL,
	"reason" text NOT NULL,
	"depth" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"given_at" timestamp with time zone,
	"given_run_id" uuid,
	"settled_at" timestamp with time zone,
	"settled_how" text,
	"settled_run_id" uuid,
	CONSTRAINT "uq_obligations_debtor_cause" UNIQUE("debtor_id","cause_id"),
	CONSTRAINT "obligations_kind_check" CHECK ("obligations"."kind" IN ('turn', 'answer')),
	CONSTRAINT "obligations_reason_check" CHECK ("obligations"."reason" IN ('own_wake', 'question', 'task_change', 'report_reply', 'workroom', 'asked_chat', 'request_decision', 'dm', 'mention', 'watched', 'follower')),
	CONSTRAINT "obligations_settled_how_check" CHECK ("obligations"."settled_how" IS NULL OR "obligations"."settled_how" IN ('given', 'read', 'answered', 'replaced', 'withdrawn', 'closed', 'handed_on', 'passed')),
	CONSTRAINT "obligations_settled_check" CHECK (("obligations"."settled_at" IS NULL) = ("obligations"."settled_how" IS NULL))
);
--> statement-breakpoint
ALTER TABLE "obligations" ADD CONSTRAINT "obligations_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "obligations" ADD CONSTRAINT "obligations_cause_id_messages_id_fk" FOREIGN KEY ("cause_id") REFERENCES "public"."messages"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_obligations_open" ON "obligations" USING btree ("debtor_id","conversation_id","cause_seq") WHERE "obligations"."settled_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_obligations_open_task" ON "obligations" USING btree ("task_id") WHERE "obligations"."settled_at" IS NULL AND "obligations"."task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_obligations_cause" ON "obligations" USING btree ("cause_id");--> statement-breakpoint
CREATE INDEX "idx_obligations_settled" ON "obligations" USING btree ("settled_at") WHERE "obligations"."settled_at" IS NOT NULL;--> statement-breakpoint
-- The questions Tasks wait on now, so that what they owe is on record from the start (T-1136). A question an agent's
-- turn was already given is marked given, as the wake rules treat it. Other calls are recorded from here on, and
-- `created_at` is left to now(): the earliest row's is when the record began (obligations/shadow.ts).
INSERT INTO "obligations" ("debtor_id", "conversation_id", "task_id", "cause_id", "cause_seq", "kind", "reason", "depth", "given_at")
SELECT "t"."waiting_for_id", "t"."workroom_conversation_id", "t"."id", "m"."id", "m"."conv_seq", 'answer', 'question', "m"."wake_depth",
  CASE WHEN coalesce("rs"."last_delivered_seq", 0) >= "m"."conv_seq" THEN now() END
FROM "tasks" AS "t"
JOIN "messages" AS "m" ON "m"."id" = "t"."waiting_event_id" AND "m"."conversation_id" = "t"."workroom_conversation_id"
LEFT JOIN "read_states" AS "rs" ON "rs"."actor_id" = "t"."waiting_for_id" AND "rs"."target_kind" = 'conv' AND "rs"."target_id" = "t"."workroom_conversation_id"
WHERE "t"."status" = 'waiting' AND "t"."waiting_for_id" IS NOT NULL
ON CONFLICT DO NOTHING;
