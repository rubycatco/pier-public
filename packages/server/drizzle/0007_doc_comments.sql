CREATE TABLE "doc_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"comment_number" bigserial NOT NULL,
	"doc_id" uuid NOT NULL,
	"version" integer NOT NULL,
	"author_id" uuid NOT NULL,
	"reply_to_id" uuid,
	"state" text DEFAULT 'published' NOT NULL,
	"anchor" jsonb,
	"body" text NOT NULL,
	"resolved_at" timestamp with time zone,
	"resolved_by" uuid,
	"event_seq" bigint,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_comments_comment_number_unique" UNIQUE("comment_number"),
	CONSTRAINT "doc_comments_state_check" CHECK ("doc_comments"."state" IN ('draft', 'published')),
	CONSTRAINT "doc_comments_published_check" CHECK (("doc_comments"."state" = 'published') = ("doc_comments"."event_seq" IS NOT NULL)),
	CONSTRAINT "doc_comments_reply_check" CHECK ("doc_comments"."reply_to_id" IS NULL OR "doc_comments"."anchor" IS NULL)
);
--> statement-breakpoint
ALTER TABLE "doc_comments" ADD CONSTRAINT "doc_comments_doc_id_docs_id_fk" FOREIGN KEY ("doc_id") REFERENCES "public"."docs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_comments" ADD CONSTRAINT "doc_comments_author_id_actors_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."actors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_comments" ADD CONSTRAINT "doc_comments_reply_to_id_doc_comments_id_fk" FOREIGN KEY ("reply_to_id") REFERENCES "public"."doc_comments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_comments" ADD CONSTRAINT "doc_comments_resolved_by_actors_id_fk" FOREIGN KEY ("resolved_by") REFERENCES "public"."actors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_doc_comments_doc" ON "doc_comments" USING btree ("doc_id","comment_number");