ALTER TABLE "actors" ADD COLUMN "totp_secret" text;--> statement-breakpoint
ALTER TABLE "actors" ADD COLUMN "totp_last_step" bigint;--> statement-breakpoint
ALTER TABLE "actors" ADD COLUMN "recovery_code_hashes" text[];--> statement-breakpoint
ALTER TABLE "actors" ADD CONSTRAINT "actors_two_factor_check" CHECK (("actors"."totp_secret" IS NULL) = ("actors"."recovery_code_hashes" IS NULL) AND ("actors"."totp_secret" IS NULL OR "actors"."kind" = 'human'));