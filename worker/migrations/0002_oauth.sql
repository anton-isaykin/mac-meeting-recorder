-- The records of the MCP server's OAuth (src/oauth.ts, src/oauthStore.ts): registered clients, grants,
-- tokens and consent pages in progress, in the layout of @cloudflare/workers-oauth-provider, which
-- expects a key-value store. Tokens and secrets are stored only as hashes.
CREATE TABLE oauth_kv (
  key TEXT PRIMARY KEY,            -- "client:<id>", "grant:<user>:<id>", "token:<user>:<grant>:<id>", ...
  value TEXT NOT NULL,
  metadata TEXT,                   -- JSON the library lists keys with (who a grant belongs to)
  expires_at INTEGER               -- Unix seconds; NULL: does not expire. Expired rows read as absent
);
CREATE INDEX oauth_kv_expires ON oauth_kv (expires_at);
