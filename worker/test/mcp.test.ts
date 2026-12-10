import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dayOrMoment, speakerTurns } from '../src/mcp.ts';

test('a date filter is a calendar day or a moment with its zone', () => {
  assert.deepEqual(dayOrMoment('2026-12-07', 'from'), { day: '2026-12-07' });
  assert.deepEqual(dayOrMoment(' 2026-12-07T22:34:52+01:00 ', 'from'), { utc: '2026-12-07T21:34:52Z' });
  assert.deepEqual(dayOrMoment('2026-12-07T09:00Z', 'to'), { utc: '2026-12-07T09:00:00Z' });
  assert.equal(dayOrMoment(undefined, 'from'), null);
  assert.equal(dayOrMoment('  ', 'from'), null);
});

test('a date filter refuses impossible days and times without a zone', () => {
  assert.throws(() => dayOrMoment('2026-02-30', 'from'), /"from" must be/);
  assert.throws(() => dayOrMoment('2026-12-07T09:00:00', 'to'), /"to" must be/);
  assert.throws(() => dayOrMoment('yesterday', 'from'));
});

test('turns of the same name are joined', () => {
  assert.deepEqual(
    speakerTurns([
      { name: 'Anna', text: 'Hi.' },
      { name: 'Anna', text: 'Can you hear me?' },
      { name: 'Me', text: 'Yes.' },
      { name: 'Anna', text: 'Good.' },
    ]),
    [
      { name: 'Anna', text: 'Hi. Can you hear me?' },
      { name: 'Me', text: 'Yes.' },
      { name: 'Anna', text: 'Good.' },
    ],
  );
});
