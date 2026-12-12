-- Keep the SQL spelling of Markdown punctuation in sync with unspelled() in refs.ts.
-- A migration that changes either function must rebuild the expression index.
CREATE FUNCTION pier_ref_plain(body text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN CASE WHEN strpos(body, '\') = 0 AND strpos(body, '&') = 0 THEN body ELSE
  regexp_replace(regexp_replace(regexp_replace(regexp_replace(
    regexp_replace(body, '\\([!-/:-@[-`{-~])', '\1', 'g'),
    '&#0*45;|&#[xX]0*2[dD];|&hyphen;|&dash;', '-', 'g'),
    '&#0*58;|&#[xX]0*3[aA];|&colon;', ':', 'g'),
    '&#0*35;|&#[xX]0*23;|&num;', '#', 'g'),
    '&#0*43;|&#[xX]0*2[bB];|&plus;', '+', 'g') END;
--> statement-breakpoint
-- These starts cannot occur inside another key. For a DM use +second:n[:k] so even
-- overlapping substrings (such as #dm:1+b:2) survive. The query checks the full form.
-- Keep longer numbers and replies together. A prefix lookup for T-2 must still admit
-- T-20 and T-2:7 before the candidate limit, just as the original substring check did.
CREATE FUNCTION pier_ref_keys(body text) RETURNS tsvector
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE
RETURN array_to_tsvector(ARRAY(
  SELECT m[1] FROM regexp_matches(pier_ref_plain(body) COLLATE "C",
    '(?:[TD]-|[#+][a-z0-9_-]{1,32}:)[0-9]{1,15}(?::[0-9]{1,15}){0,2}', 'g') AS m
));
--> statement-breakpoint
CREATE INDEX "idx_messages_chat_ref_keys" ON "messages" USING gin (pier_ref_keys("content")) WHERE "messages"."kind" = 'chat';
