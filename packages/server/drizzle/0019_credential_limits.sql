CREATE TABLE "credential_limits" (
	"credential_key" text PRIMARY KEY NOT NULL,
	"runner_id" uuid NOT NULL,
	"runtime" text NOT NULL,
	"failure" text NOT NULL,
	"limit_type" text,
	"reason" text NOT NULL,
	"reset_reported" boolean NOT NULL,
	"limited_until" timestamp with time zone NOT NULL,
	"strikes" integer NOT NULL,
	"since" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "credential_limits" ADD CONSTRAINT "credential_limits_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;