import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowedEmails, emailFromIdToken, needsRenewal, safeNext, signSession, verifySession } from '../src/auth.ts';

const b64 = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const idToken = (claims: object) => `${b64({ alg: 'RS256' })}.${b64(claims)}.signature`;
const now = Date.UTC(2026, 11, 8);
const good = {
  iss: 'https://accounts.google.com',
  aud: 'client-1',
  exp: now / 1000 + 600,
  email: 'Someone@Example.com',
  email_verified: true,
};

test('accepts a fresh ID token for this client with a verified email', () => {
  assert.equal(emailFromIdToken(idToken(good), 'client-1', now), 'someone@example.com');
});

test('refuses ID tokens with a wrong audience, issuer, expiry or an unverified email', () => {
  assert.equal(emailFromIdToken(idToken({ ...good, aud: 'other' }), 'client-1', now), null);
  assert.equal(emailFromIdToken(idToken({ ...good, iss: 'https://evil.example' }), 'client-1', now), null);
  assert.equal(emailFromIdToken(idToken({ ...good, exp: now / 1000 - 1 }), 'client-1', now), null);
  assert.equal(emailFromIdToken(idToken({ ...good, email_verified: false }), 'client-1', now), null);
  assert.equal(emailFromIdToken('garbage', 'client-1', now), null);
});

test('a session cookie verifies only with its secret and until it expires', async () => {
  const session = await signSession('me@example.com', 'secret', now + 1000);
  assert.equal(await verifySession(session, 'secret', now), 'me@example.com');
  assert.equal(await verifySession(session, 'other secret', now), null);
  assert.equal(await verifySession(session, 'secret', now + 1000), null);
  const [payload, signature] = session.split('.');
  const forged = `${b64({ e: 'evil@example.com', x: now / 1000 + 1000 })}.${signature}`;
  assert.equal(await verifySession(forged, 'secret', now), null);
  assert.equal(await verifySession(payload, 'secret', now), null);
});

test('returns only to paths on this site', () => {
  assert.equal(safeNext('/recordings?format=json'), '/recordings?format=json');
  for (const bad of [null, '', 'https://evil.example', '//evil.example', '/\\evil.example', '/auth/login']) {
    assert.equal(safeNext(bad), '/');
  }
});

test('parses the allowed emails', () => {
  assert.deepEqual([...allowedEmails({ ALLOWED_EMAILS: ' A@x.com, b@y.com ,,' })], ['a@x.com', 'b@y.com']);
  assert.equal(allowedEmails({}).size, 0);
});

test('a session is issued again an hour after it was, so it lasts 30 days from the last use', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  const day = 24 * 3600 * 1000;
  assert.equal(needsRenewal(now + 30 * day, now), false); // just issued
  assert.equal(needsRenewal(now + 30 * day - 30 * 60 * 1000, now), false); // half an hour old
  assert.equal(needsRenewal(now + 30 * day - 2 * 3600 * 1000, now), true); // two hours old
  assert.equal(needsRenewal(now + 3 * day, now), true);
});

test('a signed audio link works for its recording until it expires', async () => {
  const { signedAudioPath, audioLinkValid } = await import('../src/auth.ts');
  const now = Date.UTC(2026, 11, 9);
  const path = await signedAudioPath('rec_1xagMG9f3J', 'secret', now + 3600_000);
  const query = new URL(path, 'https://x.test').searchParams;
  const [expires, signature] = [query.get('expires')!, query.get('signature')!];
  assert.ok(path.startsWith('/audio/rec_1xagMG9f3J?'));
  assert.equal(await audioLinkValid('rec_1xagMG9f3J', expires, signature, 'secret', now), true);
  assert.equal(await audioLinkValid('rec_1xagMG9f3K', expires, signature, 'secret', now), false);
  assert.equal(await audioLinkValid('rec_1xagMG9f3J', expires, signature, 'other', now), false);
  assert.equal(await audioLinkValid('rec_1xagMG9f3J', expires, signature, 'secret', now + 3601_000), false);
  assert.equal(await audioLinkValid('rec_1xagMG9f3J', String(Number(expires) + 60), signature, 'secret', now), false);
  assert.equal(await audioLinkValid('rec_1xagMG9f3J', expires, signature, undefined, now), false);
});
