CREATE TABLE "server_leader" (
	"term" bigint PRIMARY KEY NOT NULL,
	"url" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "server_leader_one_row" ON "server_leader" USING btree ((true));--> statement-breakpoint
INSERT INTO "server_leader" ("term", "url", "expires_at") VALUES (0, '', '-infinity');
