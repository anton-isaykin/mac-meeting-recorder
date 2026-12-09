import assert from 'node:assert/strict';
import { test } from 'node:test';
import { costUsd } from '../src/elevenlabs.ts';

test('the cost of a transcription comes from the response headers', () => {
  // As ElevenLabs answered a 90-second scribe_v3 transcription.
  assert.equal(costUsd(new Headers({ 'fiat-cost-before-overages': '0.005096', 'fiat-currency': 'usd' })), 0.005096);
  assert.equal(costUsd(new Headers({ 'fiat-cost-before-overages': '0' })), 0);
});

test('an unknown cost is null', () => {
  assert.equal(costUsd(new Headers()), null);
  assert.equal(costUsd(new Headers({ 'fiat-cost-before-overages': 'n/a' })), null);
  assert.equal(costUsd(new Headers({ 'fiat-cost-before-overages': '-1' })), null);
  // Not dollars: not mixed into a dollar total.
  assert.equal(costUsd(new Headers({ 'fiat-cost-before-overages': '0.01', 'fiat-currency': 'eur' })), null);
});
