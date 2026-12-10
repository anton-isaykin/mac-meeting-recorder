import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { d1KeyValue } from '../src/oauthStore.ts';

/** The few D1 calls the store makes, on an in-memory SQLite database with the real migration. */
function fakeD1(): D1Database {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(readFileSync(fileURLToPath(new URL('../migrations/0002_oauth.sql', import.meta.url).href), 'utf8'));
  const statement = (sql: string, params: unknown[] = []) => ({
    bind: (...values: unknown[]) => statement(sql, values),
    first: async () => (sqlite.prepare(sql).get(...(params as never[])) as unknown) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...(params as never[])) }),
    run: async () => sqlite.prepare(sql).run(...(params as never[])),
  });
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (statements: { run: () => Promise<unknown> }[]) => {
      for (const s of statements) await s.run();
      return [];
    },
  } as unknown as D1Database;
}

test('the D1 store reads back text and JSON, overwrites and deletes', async () => {
  const kv = d1KeyValue(fakeD1());
  assert.equal(await kv.get('client:a'), null);
  await kv.put('client:a', JSON.stringify({ name: 'A' }));
  assert.deepEqual(await kv.get('client:a', { type: 'json' }), { name: 'A' });
  await kv.put('client:a', 'plain');
  assert.equal(await kv.get('client:a'), 'plain');
  await kv.delete('client:a');
  assert.equal(await kv.get('client:a'), null);
});

test('the D1 store forgets records once they expire', async () => {
  let clock = 1_000_000_000_000;
  const kv = d1KeyValue(fakeD1(), () => clock);
  await kv.put('token:u:g:1', 'x', { expirationTtl: 60 });
  await kv.put('grant:u:g', 'y', { expiration: clock / 1000 + 120 });
  assert.equal(await kv.get('token:u:g:1'), 'x');
  clock += 61_000;
  assert.equal(await kv.get('token:u:g:1'), null);
  assert.equal(await kv.get('grant:u:g'), 'y');
  assert.deepEqual((await kv.list({ prefix: 'token:' })).keys, []);
});

test('the D1 store lists by prefix in pages, with expiry and metadata', async () => {
  const kv = d1KeyValue(fakeD1(), () => 1_000_000_000_000);
  for (const id of ['3', '1', '2']) await kv.put(`grant:u:${id}`, 'v', { metadata: { clientId: `c${id}` }, expiration: 2_000_000_000 });
  await kv.put('grant:other:9', 'v');
  await kv.put('grants', 'not under the prefix');

  const first = await kv.list({ prefix: 'grant:u:', limit: 2 });
  assert.deepEqual(first.keys, [
    { name: 'grant:u:1', expiration: 2_000_000_000, metadata: { clientId: 'c1' } },
    { name: 'grant:u:2', expiration: 2_000_000_000, metadata: { clientId: 'c2' } },
  ]);
  assert.equal(first.list_complete, false);
  const second = await kv.list({ prefix: 'grant:u:', limit: 2, cursor: (first as { cursor: string }).cursor });
  assert.deepEqual(second.keys.map((k) => k.name), ['grant:u:3']);
  assert.equal(second.list_complete, true);
  assert.deepEqual((await kv.list({ prefix: 'grant:' })).keys.map((k) => k.name), ['grant:other:9', 'grant:u:1', 'grant:u:2', 'grant:u:3']);
});
