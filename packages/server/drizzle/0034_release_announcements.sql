CREATE TABLE "release_announcements" (
	"commit" text NOT NULL,
	"built_at" text NOT NULL,
	"tasks" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "release_announcements_commit_built_at_pk" PRIMARY KEY("commit","built_at")
);
