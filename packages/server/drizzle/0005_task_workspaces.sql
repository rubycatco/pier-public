CREATE TABLE "task_workspaces" (
	"task_id" uuid NOT NULL,
	"runner_id" uuid NOT NULL,
	"repo_path" text NOT NULL,
	"path" text NOT NULL,
	"branch" text NOT NULL,
	"made_by" uuid NOT NULL,
	"kept_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "task_workspaces_task_id_runner_id_repo_path_pk" PRIMARY KEY("task_id","runner_id","repo_path")
);
--> statement-breakpoint
ALTER TABLE "task_workspaces" ADD CONSTRAINT "task_workspaces_task_id_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."tasks"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_workspaces" ADD CONSTRAINT "task_workspaces_runner_id_runners_id_fk" FOREIGN KEY ("runner_id") REFERENCES "public"."runners"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "task_workspaces" ADD CONSTRAINT "task_workspaces_made_by_actors_id_fk" FOREIGN KEY ("made_by") REFERENCES "public"."actors"("id") ON DELETE no action ON UPDATE no action;