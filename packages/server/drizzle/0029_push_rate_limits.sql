CREATE TABLE "push_rate_limits" (
	"actor_id" uuid NOT NULL,
	"direction" text NOT NULL,
	"minute" timestamp with time zone NOT NULL,
	"used" integer NOT NULL,
	CONSTRAINT "push_rate_limits_actor_id_direction_pk" PRIMARY KEY("actor_id","direction")
);
--> statement-breakpoint
ALTER TABLE "push_rate_limits" ADD CONSTRAINT "push_rate_limits_actor_id_actors_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."actors"("id") ON DELETE cascade ON UPDATE no action;