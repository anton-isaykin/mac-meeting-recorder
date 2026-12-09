import assert from 'node:assert/strict';
import { test } from 'node:test';
import { callStart, localStart, utcSeconds } from '../src/time.ts';

const now = Date.parse('2026-12-08T12:00:00Z');

test('call start times become UTC with whole seconds, and keep their offset', () => {
  assert.deepEqual(callStart('2026-12-07T22:34:52+01:00', now), { utc: '2026-12-07T21:34:52Z', offsetMinutes: 60 });
  assert.deepEqual(callStart('2026-12-07T16:34:52-05:00', now), { utc: '2026-12-07T21:34:52Z', offsetMinutes: -300 });
  assert.deepEqual(callStart('2026-12-07T21:34:52.987Z', now), { utc: '2026-12-07T21:34:52Z', offsetMinutes: 0 });
  assert.deepEqual(callStart('2026-12-07T22:34+0100', now), { utc: '2026-12-07T21:34:00Z', offsetMinutes: 60 });
  assert.deepEqual(callStart(' 2026-12-07T21:34:52z ', now), { utc: '2026-12-07T21:34:52Z', offsetMinutes: 0 });
  assert.deepEqual(callStart('2026-12-08T03:04:52+05:30', now), { utc: '2026-12-07T21:34:52Z', offsetMinutes: 330 });
});

test('a stored start reads as the clock of the place it was recorded in', () => {
  assert.equal(localStart('2026-12-07T21:34:52Z', 60), '2026-12-07T22:34:52+01:00');
  assert.equal(localStart('2026-12-07T21:34:52Z', -300), '2026-12-07T16:34:52-05:00');
  assert.equal(localStart('2026-12-07T21:34:52Z', 330), '2026-12-08T03:04:52+05:30');
  assert.equal(localStart('2026-12-07T21:34:52Z', 0), '2026-12-07T21:34:52+00:00');
});

test('a start time without a zone, implausible or missing is refused', () => {
  assert.equal(callStart('2026-12-07T22:34:52', now), null);
  assert.equal(callStart('2026-12-07', now), null);
  assert.equal(callStart('yesterday', now), null);
  assert.equal(callStart('1999-12-31T23:59:59Z', now), null);
  assert.equal(callStart('2026-12-10T00:00:00Z', now), null);
  assert.equal(callStart('2026-13-07T22:34:52Z', now), null);
  assert.equal(callStart('2026-12-07T22:34:52+15:00', now), null);
  assert.equal(callStart(undefined, now), null);
  assert.equal(callStart(1765143292000, now), null);
});

test('utcSeconds drops milliseconds', () => {
  assert.equal(utcSeconds(Date.parse('2026-12-07T21:34:52.999Z')), '2026-12-07T21:34:52Z');
});
