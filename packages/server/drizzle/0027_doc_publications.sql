CREATE TABLE "doc_public_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"doc_id" uuid NOT NULL,
	"publication_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"share_token" text,
	"created_by" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"revoked_by" uuid,
	CONSTRAINT "doc_public_links_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "doc_public_links_token_hash_check" CHECK ("doc_public_links"."token_hash" ~ '^[0-9a-f]{64}$'),
	CONSTRAINT "doc_public_links_revoked_check" CHECK (("doc_public_links"."revoked_at" IS NULL) = ("doc_public_links"."revoked_by" IS NULL)),
	CONSTRAINT "doc_public_links_share_token_check" CHECK (("doc_public_links"."revoked_at" IS NULL) = ("doc_public_links"."share_token" IS NOT NULL))
);
--> statement-breakpoint
CREATE TABLE "doc_publication_drafts" (
	"doc_id" uuid PRIMARY KEY NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"source_version" integer NOT NULL,
	"title" text NOT NULL,
	"content" text NOT NULL,
	"byline" text,
	"content_sha256" text NOT NULL,
	"approval_nonce" uuid DEFAULT gen_random_uuid() NOT NULL,
	"discarded_at" timestamp with time zone,
	"author_private_excerpt_blocked_by" uuid[] DEFAULT '{}'::uuid[] NOT NULL,
	"updated_by" uuid NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_publication_drafts_revision_check" CHECK ("doc_publication_drafts"."revision" >= 1),
	CONSTRAINT "doc_publication_drafts_source_version_check" CHECK ("doc_publication_drafts"."source_version" >= 1),
	CONSTRAINT "doc_publication_drafts_sha256_check" CHECK ("doc_publication_drafts"."content_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
CREATE TABLE "doc_publications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"doc_id" uuid NOT NULL,
	"publication_number" integer NOT NULL,
	"source_version" integer NOT NULL,
	"draft_revision" integer NOT NULL,
	"title" text NOT NULL,
	"content" text NOT NULL,
	"byline" text,
	"content_sha256" text NOT NULL,
	"approved_by" uuid NOT NULL,
	"approved_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "doc_publications_doc_number_key" UNIQUE("doc_id","publication_number"),
	CONSTRAINT "doc_publications_number_check" CHECK ("doc_publications"."publication_number" >= 1),
	CONSTRAINT "doc_publications_source_version_check" CHECK ("doc_publications"."source_version" >= 1),
	CONSTRAINT "doc_publications_draft_revision_check" CHECK ("doc_publications"."draft_revision" >= 1),
	CONSTRAINT "doc_publications_sha256_check" CHECK ("doc_publications"."content_sha256" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "doc_public_links" ADD CONSTRAINT "doc_public_links_doc_id_docs_id_fk" FOREIGN KEY ("doc_id") REFERENCES "public"."docs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_public_links" ADD CONSTRAINT "doc_public_links_publication_id_doc_publications_id_fk" FOREIGN KEY ("publication_id") REFERENCES "public"."doc_publications"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_public_links" ADD CONSTRAINT "doc_public_links_created_by_actors_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."actors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_public_links" ADD CONSTRAINT "doc_public_links_revoked_by_actors_id_fk" FOREIGN KEY ("revoked_by") REFERENCES "public"."actors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_publication_drafts" ADD CONSTRAINT "doc_publication_drafts_doc_id_docs_id_fk" FOREIGN KEY ("doc_id") REFERENCES "public"."docs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_publication_drafts" ADD CONSTRAINT "doc_publication_drafts_updated_by_actors_id_fk" FOREIGN KEY ("updated_by") REFERENCES "public"."actors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_publications" ADD CONSTRAINT "doc_publications_doc_id_docs_id_fk" FOREIGN KEY ("doc_id") REFERENCES "public"."docs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "doc_publications" ADD CONSTRAINT "doc_publications_approved_by_actors_id_fk" FOREIGN KEY ("approved_by") REFERENCES "public"."actors"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_doc_public_links_active_doc" ON "doc_public_links" USING btree ("doc_id") WHERE "doc_public_links"."revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "idx_doc_public_links_publication" ON "doc_public_links" USING btree ("publication_id");