-- T-1493: the owner may delete a thread. Its Runs stay, with their usage, and no longer name a conversation; one that is
-- starting, running or idle always does, so no Run is ever started or resumed without a place.
ALTER TABLE "runs" DROP CONSTRAINT "runs_target_conversation_id_conversations_id_fk";
--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "target_conversation_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_target_conversation_id_conversations_id_fk" FOREIGN KEY ("target_conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_active_target_check" CHECK ("runs"."target_conversation_id" IS NOT NULL OR NOT "runs"."status" IN ('starting', 'running', 'idle'));