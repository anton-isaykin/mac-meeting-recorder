import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ID_FORMAT, idTime, isId, newId } from '../src/ids.ts';

test('ids are kind, base62 Unix seconds and four random characters', () => {
  const at = Date.parse('2026-12-07T21:34:52Z');
  const id = newId('rec', at);
  assert.match(id, /^rec_1xagMG[0-9A-Za-z]{4}$/);
  assert.match(id, ID_FORMAT);
  assert.equal(idTime(id), at);
  assert.equal(isId(id, 'rec'), true);
  assert.equal(isId(id, 'per'), false);
  assert.equal(isId('2026-12-07_22-34_Zoom', 'rec'), false);
});

test('ids of one kind sort by creation time', () => {
  const ids = [0, 1, 61, 62, 3843, 1_800_000_000].map((s) => newId('per', s * 1000));
  assert.deepEqual([...ids].sort(), ids);
  assert.notEqual(newId('voi', 0), newId('voi', 0)); // random tail (fails once in 14.8 million runs)
});
