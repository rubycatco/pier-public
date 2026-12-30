-- T-2321: several Claude accounts side by side on one computer: which an agent uses, and which a review ran on. Null for
-- every row, which is the computer's own sign-in, so nothing changes until the owner chooses. `panel_runs` goes before
-- `actors`, the order in which settling a review locks them.
ALTER TABLE "panel_runs" ADD COLUMN "credential_key" text;--> statement-breakpoint
ALTER TABLE "actors" ADD COLUMN "claude_accounts" jsonb;