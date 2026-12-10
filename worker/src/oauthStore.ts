// Where the OAuth library (src/oauth.ts) keeps its records: clients, grants, tokens, consent pages
// in progress. It is written for a KV namespace (`env.OAUTH_KV`); this gives it one backed by the
// D1 table `oauth_kv` instead. Only what the library uses: get (text or JSON), put (with an expiry
// and metadata), delete, and list by prefix with a cursor. An expired record reads as absent and is
// deleted at the next write. The library stores secrets only as hashes and encrypts what it keeps
// for a token, so the table holds nothing that opens anything by itself.

const DEFAULT_LIST_LIMIT = 1000;

interface Row {
  key: string;
  value: string;
  metadata: string | null;
  expires_at: number | null;
}

interface PutOptions {
  expiration?: number;
  expirationTtl?: number;
  metadata?: unknown;
}

interface ListOptions {
  prefix?: string | null;
  limit?: number;
  cursor?: string | null;
}

export function d1KeyValue(db: D1Database, now: () => number = Date.now): KVNamespace {
  const seconds = () => Math.floor(now() / 1000);
  const live = 'AND (expires_at IS NULL OR expires_at > ?)';
  const store = {
    async get(key: string, options?: string | { type?: string }) {
      const type = typeof options === 'string' ? options : (options?.type ?? 'text');
      const row = await db.prepare(`SELECT value FROM oauth_kv WHERE key = ? ${live}`).bind(key, seconds()).first<{ value: string }>();
      if (!row) return null;
      if (type === 'json') return JSON.parse(row.value);
      if (type === 'text') return row.value;
      throw new Error(`oauth_kv: get as ${type} is not supported`);
    },

    async put(key: string, value: string, options: PutOptions = {}) {
      if (typeof value !== 'string') throw new Error('oauth_kv: only text values are supported');
      const expiresAt =
        options.expiration !== undefined
          ? Math.floor(options.expiration)
          : options.expirationTtl !== undefined
            ? seconds() + Math.floor(options.expirationTtl)
            : null;
      const metadata = options.metadata === undefined ? null : JSON.stringify(options.metadata);
      await db.batch([
        db
          .prepare(
            `INSERT INTO oauth_kv (key, value, metadata, expires_at) VALUES (?, ?, ?, ?)
             ON CONFLICT (key) DO UPDATE SET value = excluded.value, metadata = excluded.metadata, expires_at = excluded.expires_at`,
          )
          .bind(key, value, metadata, expiresAt),
        db.prepare('DELETE FROM oauth_kv WHERE expires_at <= ?').bind(seconds()),
      ]);
    },

    async delete(key: string) {
      await db.prepare('DELETE FROM oauth_kv WHERE key = ?').bind(key).run();
    },

    /** Keys in order, after `cursor` (the last key of the previous page). */
    async list(options: ListOptions = {}) {
      const prefix = options.prefix ?? '';
      const limit = Math.max(1, Math.min(DEFAULT_LIST_LIMIT, options.limit ?? DEFAULT_LIST_LIMIT));
      const { results } = await db
        .prepare(
          `SELECT key, metadata, expires_at FROM oauth_kv
           WHERE substr(key, 1, ?) = ? AND key > ? ${live} ORDER BY key LIMIT ?`,
        )
        .bind(prefix.length, prefix, options.cursor ?? '', seconds(), limit + 1)
        .all<Omit<Row, 'value'>>();
      const page = results.slice(0, limit);
      const keys = page.map((r) => ({
        name: r.key,
        ...(r.expires_at === null ? {} : { expiration: r.expires_at }),
        ...(r.metadata === null ? {} : { metadata: JSON.parse(r.metadata) }),
      }));
      return results.length > limit
        ? { keys, list_complete: false, cursor: page[page.length - 1].key, cacheStatus: null }
        : { keys, list_complete: true, cacheStatus: null };
    },
  };
  return store as unknown as KVNamespace;
}
