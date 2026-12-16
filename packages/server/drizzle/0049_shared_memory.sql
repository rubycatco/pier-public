CREATE TABLE "memory_bundles" (
	"agent_id" uuid PRIMARY KEY NOT NULL,
	"bundle" "bytea" NOT NULL
);
--> statement-breakpoint
CREATE TABLE "shared_storage" (
	"singleton" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"key_digest" text NOT NULL,
	CONSTRAINT "shared_storage_singleton" CHECK ("shared_storage"."singleton")
);
--> statement-breakpoint
ALTER TABLE "memory_bundles" ADD CONSTRAINT "memory_bundles_agent_id_actors_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."actors"("id") ON DELETE no action ON UPDATE no action;