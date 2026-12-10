ALTER TABLE "conversations" ADD COLUMN "host_id" uuid;--> statement-breakpoint
ALTER TABLE "conversations" ADD COLUMN "host_from_seq" bigint;--> statement-breakpoint
ALTER TABLE "read_states" ADD COLUMN "replies_wake_after_seq" bigint;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_host_id_actors_id_fk" FOREIGN KEY ("host_id") REFERENCES "public"."actors"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_host_check" CHECK ("conversations"."host_id" IS NULL OR "conversations"."kind" IN ('channel', 'private'));