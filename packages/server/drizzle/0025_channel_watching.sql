ALTER TABLE "conversation_members" ADD COLUMN "watch_from_seq" bigint;--> statement-breakpoint
-- A channel's host watches it from when it was named; a host of a public channel it never joined joins it now.
INSERT INTO "conversation_members" ("conversation_id", "actor_id", "role", "watch_from_seq")
  SELECT "id", "host_id", 'member', coalesce("host_from_seq", 0) FROM "conversations" WHERE "host_id" IS NOT NULL
  ON CONFLICT ("conversation_id", "actor_id") DO UPDATE SET "watch_from_seq" = excluded."watch_from_seq";--> statement-breakpoint
-- An agent that stood by in a channel is on standby there now, which wakes it for replies in the threads it follows:
-- those said while it stood by stay unread and wake it no more, as when it stopped standing by.
UPDATE "read_states" AS "thread_state"
  SET "replies_wake_after_seq" = GREATEST(coalesce("thread_state"."replies_wake_after_seq", 0), "thread"."last_seq")
  FROM "conversations" AS "thread", "read_states" AS "channel_state"
  WHERE "thread_state"."target_kind" = 'conv' AND "thread_state"."target_id" = "thread"."id" AND "thread"."kind" = 'thread'
    AND "channel_state"."actor_id" = "thread_state"."actor_id" AND "channel_state"."target_kind" = 'conv'
    AND "channel_state"."target_id" = "thread"."parent_conversation_id" AND "channel_state"."mute_from_seq" IS NOT NULL;--> statement-breakpoint
-- A thread muted for itself is one its reader no longer follows.
UPDATE "read_states" AS "state" SET "following" = false
  FROM "conversations" AS "thread"
  WHERE "state"."target_kind" = 'conv' AND "state"."target_id" = "thread"."id" AND "thread"."kind" = 'thread'
    AND "state"."mute_from_seq" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_host_check";--> statement-breakpoint
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_host_id_actors_id_fk";--> statement-breakpoint
ALTER TABLE "conversations" DROP COLUMN "host_id";--> statement-breakpoint
ALTER TABLE "conversations" DROP COLUMN "host_from_seq";--> statement-breakpoint
ALTER TABLE "read_states" DROP COLUMN "mute_from_seq";
