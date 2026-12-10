CREATE TABLE "actors" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"handle" text NOT NULL,
	"display_name" text NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"auth_hash" text,
	"default_runner_id" uuid,
	"allow_cloud_overflow" boolean DEFAULT false NOT NULL,
	"runtime" text,
	"model" text,
	"description" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"wake_backoff_until" timestamp with time zone,
	"poison_message_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "actors_handle_unique" UNIQUE("handle"),
	CONSTRAINT "actors_kind_check" CHECK ("actors"."kind" IN ('human', 'agent')),
	CONSTRAINT "actors_role_check" CHECK ("actors"."role" IN ('owner', 'admin', 'member'))
);
--> statement-breakpoint
CREATE TABLE "conversation_members" (
	"conversation_id" uuid NOT NULL,
	"actor_id" uuid NOT NULL,
	"role" text DEFAULT 'member' NOT NULL,
	"joined_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversation_members_conversation_id_actor_id_pk" PRIMARY KEY("conversation_id","actor_id"),
	CONSTRAINT "conversation_members_role_check" CHECK ("conversation_members"."role" IN ('admin', 'member'))
);
--> statement-breakpoint
CREATE TABLE "conversations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"name" text,
	"parent_conversation_id" uuid,
	"parent_message_id" uuid,
	"dm_key" text,
	"last_seq" bigint DEFAULT 0 NOT NULL,
	"last_chat_seq" bigint DEFAULT 0 NOT NULL,
	"last_chat_at" timestamp with time zone,
	"archived_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "conversations_dm_key_unique" UNIQUE("dm_key"),
	CONSTRAINT "conversations_kind_check" CHECK ("conversations"."kind" IN ('channel', 'private', 'dm', 'thread', 'task')),
	CONSTRAINT "conversations_dm_key_check" CHECK (("conversations"."kind" = 'dm') = ("conversations"."dm_key" IS NOT NULL)),
	CONSTRAINT "conversations_thread_parent_check" CHECK ("conversations"."kind" <> 'thread' OR ("conversations"."parent_conversation_id" IS NOT NULL AND "conversations"."parent_message_id" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"conversation_id" uuid NOT NULL,
	"conv_seq" bigint NOT NULL,
	"sender_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"counts_unread" boolean DEFAULT true NOT NULL,
	"breaks_freshness" boolean DEFAULT true NOT NULL,
	"content" text NOT NULL,
	"metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"mentions" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"wake_depth" integer DEFAULT 0 NOT NULL,
	"idempotency_key" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "messages_conversation_id_conv_seq_key" UNIQUE("conversation_id","conv_seq"),
	CONSTRAINT "messages_kind_check" CHECK ("messages"."kind" IN ('chat', 'event', 'projection'))
);
--> statement-breakpoint
CREATE TABLE "read_states" (
	"actor_id" uuid NOT NULL,
	"target_kind" text NOT NULL,
	"target_id" uuid NOT NULL,
	"last_read_seq" bigint DEFAULT 0 NOT NULL,
	"following" boolean DEFAULT true NOT NULL,
	"mute_from_seq" bigint,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "read_states_actor_id_target_kind_target_id_pk" PRIMARY KEY("actor_id","target_kind","target_id"),
	CONSTRAINT "read_states_target_kind_check" CHECK ("read_states"."target_kind" IN ('conv', 'doc'))
);
--> statement-breakpoint
CREATE TABLE "runners" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"config" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"token_hash" text NOT NULL,
	"owner_actor_id" uuid NOT NULL,
	"last_seen_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "runners_kind_check" CHECK ("runners"."kind" IN ('local_daemon', 'e2b', 'cf_sandbox'))
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"agent_id" uuid NOT NULL,
	"task_id" uuid,
	"target_conversation_id" uuid NOT NULL,
	"runner_id" uuid NOT NULL,
	"external_ref" text,
	"credential_key" text,
	"lease_epoch" bigint,
	"lease_expires_at" timestamp with time zone,
	"runtime_session_id" text,
	"status" text NOT NULL,
	"input_new_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_read_tokens" bigint DEFAULT 0 NOT NULL,
	"cache_write_tokens" bigint DEFAULT 0 NOT NULL,
	"output_tokens" bigint DEFAULT 0 NOT NULL,
	"last_event_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "runs_status_check" CHECK ("runs"."status" IN ('starting', 'running', 'idle', 'stopped', 'failed', 'fenced'))
);
--> statement-breakpoint
ALTER TABLE "actors" ADD CONSTRAINT "actors_default_runner_id_runners_id_fk" FOREIGN KEY ("default_runner_id") REFERENCES "public"."runners"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_actor_id_actors_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."actors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_parent_conversation_id_conversations_id_fk" FOREIGN KEY ("parent_conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_parent_message_id_messages_id_fk" FOREIGN KEY ("parent_message_id") REFERENCES "public"."messages"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_sender_id_actors_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."actors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "read_states" ADD CONSTRAINT "read_states_actor_id_actors_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."actors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runners" ADD CONSTRAINT "runners_owner_actor_id_actors_id_fk" FOREIGN KEY ("owner_actor_id") REFERENCES "public"."actors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_agent_id_actors_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."actors"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_target_conversation_id_conversations_id_fk" FOREIGN KEY ("target_conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_thread_per_message" ON "conversations" USING btree ("parent_message_id") WHERE "conversations"."kind" = 'thread';--> statement-breakpoint
CREATE UNIQUE INDEX "uq_messages_idempotency" ON "messages" USING btree ("sender_id","conversation_id","idempotency_key") WHERE "messages"."idempotency_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_active_coordinator_run" ON "runs" USING btree ("agent_id") WHERE "runs"."task_id" IS NULL AND "runs"."status" IN ('starting', 'running', 'idle');--> statement-breakpoint
CREATE UNIQUE INDEX "uq_active_task_run" ON "runs" USING btree ("task_id") WHERE "runs"."task_id" IS NOT NULL AND "runs"."status" IN ('starting', 'running', 'idle');--> statement-breakpoint
CREATE INDEX "idx_runs_agent_conv_recent" ON "runs" USING btree ("agent_id","target_conversation_id","ended_at" DESC NULLS LAST);