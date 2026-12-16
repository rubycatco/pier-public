ALTER TABLE "actors" ADD COLUMN "former_handles" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_actors_former_handles" ON "actors" USING gin ("former_handles");--> statement-breakpoint
ALTER TABLE "actors" ADD CONSTRAINT "actors_former_handles_check" CHECK (cardinality("actors"."former_handles") = 0 OR "actors"."kind" = 'agent');