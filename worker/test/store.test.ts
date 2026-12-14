import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayName, skippedName } from '../src/store.ts';

test('voices without a person are called by their number', () => {
  assert.equal(displayName({ id: null, name: null, isMe: false }, 'speaker_3'), 'Voice 3');
  assert.equal(displayName({ id: 'per_1', name: null, isMe: true }, 'speaker_3'), 'Me');
  assert.equal(displayName({ id: 'per_1', name: 'Maria', isMe: false }, 'speaker_3'), 'Maria');
});

test('several voices left unnamed in one recording keep their numbers', () => {
  assert.equal(skippedName('speaker_2', 1), 'Unknown');
  assert.equal(skippedName('speaker_2', 3), 'Unknown 2');
  // A library voice has no number to keep.
  assert.equal(skippedName('voi_1xagMG9f3J', 3), 'Unknown');
});
