ALTER TABLE "docs" ADD COLUMN "folder" text;--> statement-breakpoint
ALTER TABLE "docs" ADD CONSTRAINT "docs_folder_check" CHECK ("docs"."folder" IS NULL OR "docs"."folder" ~ '^[^/]+(/[^/]+)*$');