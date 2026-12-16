-- The follow-up messages of a call, written by a language model (src/followUp.ts): a JSON object, one
-- entry per recipient: a voice's label, or "all" for everyone. Emptied when the call is transcribed again.
ALTER TABLE recordings ADD COLUMN follow_ups TEXT;

-- Prompts changed on the Prompts page. One that is not here is the default in src/prompts.ts.
CREATE TABLE prompts (
  id TEXT PRIMARY KEY,             -- "follow-up"
  text TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
);
