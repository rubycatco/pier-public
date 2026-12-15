ALTER TABLE "actors" ADD COLUMN "email" text;--> statement-breakpoint
ALTER TABLE "actors" ADD COLUMN "email_link_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "actors" ADD CONSTRAINT "actors_email_unique" UNIQUE("email");--> statement-breakpoint
ALTER TABLE "actors" ADD CONSTRAINT "actors_email_check" CHECK ("actors"."email" IS NULL OR ("actors"."kind" = 'human' AND "actors"."email" = lower("actors"."email")));