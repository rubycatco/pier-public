-- T-1361: Docs' public pages are retired. The server before this release (PR #642) no longer reads or writes the three
-- tables below, so they go with their rows. Docs, their versions and comments stay as they are.
-- Six old Task events asked to publish Docs (`waiting_action` of kind `publish_docs`), a kind no server takes any
-- more: only that key goes, so none of them reads as a request again; their text, `waiting_options` and the decisions
-- recorded after them stay. `publish_blocks` (what blocked publishing, on a decision's event) goes the same way.
UPDATE "messages" SET "metadata" = "metadata" - 'waiting_action' WHERE "metadata" -> 'waiting_action' ->> 'kind' = 'publish_docs';--> statement-breakpoint
UPDATE "messages" SET "metadata" = "metadata" - 'publish_blocks' WHERE "metadata" ? 'publish_blocks';--> statement-breakpoint
DROP TABLE "doc_public_links" CASCADE;--> statement-breakpoint
DROP TABLE "doc_publication_drafts" CASCADE;--> statement-breakpoint
DROP TABLE "doc_publications" CASCADE;
