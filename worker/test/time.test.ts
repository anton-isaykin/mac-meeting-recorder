import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callStart, utcSeconds } from '../src/time.ts';

const now = Date.parse('2026-12-08T12:00:00Z');

test('call start times become UTC with whole seconds', () => {
  assert.equal(callStart('2026-12-07T22:34:52+01:00', now), '2026-12-07T21:34:52Z');
  assert.equal(callStart('2026-12-07T16:34:52-05:00', now), '2026-12-07T21:34:52Z');
  assert.equal(callStart('2026-12-07T21:34:52.987Z', now), '2026-12-07T21:34:52Z');
  assert.equal(callStart('2026-12-07T22:34+0100', now), '2026-12-07T21:34:00Z');
  assert.equal(callStart(' 2026-12-07T21:34:52z ', now), '2026-12-07T21:34:52Z');
});

test('a start time without a zone, implausible or missing is refused', () => {
  assert.equal(callStart('2026-12-07T22:34:52', now), null);
  assert.equal(callStart('2026-12-07', now), null);
  assert.equal(callStart('yesterday', now), null);
  assert.equal(callStart('1999-12-31T23:59:59Z', now), null);
  assert.equal(callStart('2026-12-10T00:00:00Z', now), null);
  assert.equal(callStart('2026-13-07T22:34:52Z', now), null);
  assert.equal(callStart(undefined, now), null);
  assert.equal(callStart(1765143292000, now), null);
});

test('utcSeconds drops milliseconds', () => {
  assert.equal(utcSeconds(Date.parse('2026-12-07T21:34:52.999Z')), '2026-12-07T21:34:52Z');
});
