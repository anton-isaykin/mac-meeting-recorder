// Access control: every request needs either the app's bearer token (INGEST_TOKEN) or a browser
// session from a Google sign-in with an allowed email (ALLOWED_EMAILS). Nothing is open.
// A session lasts 30 days from its last use: every request renews it (at most once an hour).
//
//   GET /auth/login      redirects to Google (?next=/path to come back to)
//   GET /auth/callback   Google redirects here; sets the session cookie
//   GET /auth/logout     clears the session cookie

export interface AuthEnv {
  INGEST_TOKEN?: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  /** Comma-separated emails that may sign in. */
  ALLOWED_EMAILS?: string;
  /** Random string that signs the session cookies. */
  SESSION_SECRET?: string;
}

const SESSION_COOKIE = 'mr_session';
const STATE_COOKIE = 'mr_oauth';
const SESSION_SECONDS = 30 * 24 * 3600;
/** A session cookie older than this is issued again on the next request. */
const SESSION_RENEW_AFTER_SECONDS = 3600;
const STATE_SECONDS = 600;
const GOOGLE_AUTH = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN = 'https://oauth2.googleapis.com/token';

const encoder = new TextEncoder();

/** What authenticate decided: answer with `response`, or go on (and set `renew` as a cookie, if any). */
export type AuthResult = { response: Response } | { response: null; renew: string | null };

/**
 * Answers /auth/* and refuses requests that are not signed in. Otherwise the request may go on to
 * the router; a browser session that is due for renewal comes back as a Set-Cookie value.
 */
export async function authenticate(request: Request, env: AuthEnv): Promise<AuthResult> {
  const url = new URL(request.url);
  if (url.pathname === '/auth/login') return { response: startLogin(url, env) };
  if (url.pathname === '/auth/callback') return { response: await finishLogin(request, url, env) };
  if (url.pathname === '/auth/logout') {
    return { response: text('Signed out.', 200, { 'set-cookie': cookie(url, SESSION_COOKIE, '', '/', 0) }) };
  }

  const bearer = /^Bearer (.+)$/.exec(request.headers.get('authorization') ?? '')?.[1];
  if (bearer !== undefined) {
    if (env.INGEST_TOKEN && safeEqual(bearer, env.INGEST_TOKEN)) return { response: null, renew: null };
    return { response: json({ error: 'Wrong bearer token' }, 401) };
  }
  const session = readCookie(request, SESSION_COOKIE);
  if (session && env.SESSION_SECRET) {
    const now = Date.now();
    const verified = await readSession(session, env.SESSION_SECRET, now);
    if (verified && allowedEmails(env).has(verified.email)) {
      const renew = needsRenewal(verified.expiresAt, now)
        ? cookie(url, SESSION_COOKIE, await signSession(verified.email, env.SESSION_SECRET, now + SESSION_SECONDS * 1000), '/', SESSION_SECONDS)
        : null;
      return { response: null, renew };
    }
  }

  if (request.method === 'GET' && (request.headers.get('accept') ?? '').includes('text/html')) {
    const login = new URL('/auth/login', url);
    login.searchParams.set('next', url.pathname + url.search);
    return { response: Response.redirect(login.toString(), 302) };
  }
  return { response: json({ error: `Sign in at ${url.origin}/auth/login, or send Authorization: Bearer <INGEST_TOKEN>` }, 401) };
}

function startLogin(url: URL, env: AuthEnv): Response {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.SESSION_SECRET || allowedEmails(env).size === 0) {
    return text('Google sign-in is not configured (GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, ALLOWED_EMAILS, SESSION_SECRET).', 503);
  }
  const state = randomToken();
  const next = safeNext(url.searchParams.get('next'));
  const google = new URL(GOOGLE_AUTH);
  google.search = new URLSearchParams({
    client_id: env.GOOGLE_CLIENT_ID,
    redirect_uri: redirectUri(url),
    response_type: 'code',
    scope: 'openid email',
    state,
    prompt: 'select_account',
  }).toString();
  const emails = [...allowedEmails(env)];
  if (emails.length === 1) google.searchParams.set('login_hint', emails[0]);
  return new Response(null, {
    status: 302,
    headers: {
      location: google.toString(),
      'set-cookie': cookie(url, STATE_COOKIE, `${state}.${base64url(encoder.encode(next))}`, '/auth', STATE_SECONDS),
    },
  });
}

async function finishLogin(request: Request, url: URL, env: AuthEnv): Promise<Response> {
  if (!env.GOOGLE_CLIENT_ID || !env.GOOGLE_CLIENT_SECRET || !env.SESSION_SECRET) {
    return text('Google sign-in is not configured.', 503);
  }
  const clearState = cookie(url, STATE_COOKIE, '', '/auth', 0);
  const [state, nextEncoded] = (readCookie(request, STATE_COOKIE) ?? '').split('.');
  const code = url.searchParams.get('code');
  if (!state || !code || !safeEqual(state, url.searchParams.get('state') ?? '')) {
    return text(`Sign-in expired or was not started here. Try again: ${url.origin}/auth/login`, 400, { 'set-cookie': clearState });
  }

  const response = await fetch(GOOGLE_TOKEN, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code,
      client_id: env.GOOGLE_CLIENT_ID,
      client_secret: env.GOOGLE_CLIENT_SECRET,
      redirect_uri: redirectUri(url),
      grant_type: 'authorization_code',
    }),
  });
  if (!response.ok) {
    console.error(`Google token exchange failed: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`);
    return text('Google sign-in failed. Try again.', 502, { 'set-cookie': clearState });
  }
  const { id_token: idToken } = (await response.json()) as { id_token?: string };
  // The ID token came straight from Google's token endpoint over TLS, so its signature needs no
  // check (OpenID Connect Core 3.1.3.7); its claims still do.
  const email = idToken ? emailFromIdToken(idToken, env.GOOGLE_CLIENT_ID, Date.now()) : null;
  if (!email || !allowedEmails(env).has(email)) {
    console.warn(`Refused a Google sign-in${email ? ` by ${email}` : ''}`);
    return text('This Google account has no access.', 403, { 'set-cookie': clearState });
  }

  const session = await signSession(email, env.SESSION_SECRET, Date.now() + SESSION_SECONDS * 1000);
  const headers = new Headers({ location: safeNext(decodeNext(nextEncoded)) });
  headers.append('set-cookie', clearState);
  headers.append('set-cookie', cookie(url, SESSION_COOKIE, session, '/', SESSION_SECONDS));
  console.log(`${email} signed in`);
  return new Response(null, { status: 302, headers });
}

// MARK: Pure helpers (unit-tested)

/** The verified email of a Google ID token's claims, or null if they are not acceptable. */
export function emailFromIdToken(idToken: string, clientId: string, now: number): string | null {
  try {
    const claims = JSON.parse(new TextDecoder().decode(fromBase64url(idToken.split('.')[1] ?? ''))) as Record<string, unknown>;
    const issuerOk = claims.iss === 'https://accounts.google.com' || claims.iss === 'accounts.google.com';
    const fresh = typeof claims.exp === 'number' && claims.exp * 1000 > now;
    if (!issuerOk || claims.aud !== clientId || !fresh || claims.email_verified !== true) return null;
    return typeof claims.email === 'string' ? claims.email.toLowerCase() : null;
  } catch {
    return null;
  }
}

export async function signSession(email: string, secret: string, expiresAt: number): Promise<string> {
  const payload = base64url(encoder.encode(JSON.stringify({ e: email, x: Math.floor(expiresAt / 1000) })));
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(payload));
  return `${payload}.${base64url(new Uint8Array(signature))}`;
}

/** The email of a valid, unexpired session cookie, or null. */
export async function verifySession(value: string, secret: string, now: number): Promise<string | null> {
  return (await readSession(value, secret, now))?.email ?? null;
}

/** Whether a session expiring at `expiresAt` (ms) was issued long enough ago to issue it again. */
export function needsRenewal(expiresAt: number, now: number): boolean {
  return expiresAt - now < (SESSION_SECONDS - SESSION_RENEW_AFTER_SECONDS) * 1000;
}

async function readSession(value: string, secret: string, now: number): Promise<{ email: string; expiresAt: number } | null> {
  const [payload, signature] = value.split('.');
  if (!payload || !signature) return null;
  try {
    const valid = await crypto.subtle.verify('HMAC', await hmacKey(secret), fromBase64url(signature), encoder.encode(payload));
    if (!valid) return null;
    const { e, x } = JSON.parse(new TextDecoder().decode(fromBase64url(payload))) as { e?: unknown; x?: unknown };
    if (typeof e !== 'string' || typeof x !== 'number' || x * 1000 <= now) return null;
    return { email: e, expiresAt: x * 1000 };
  } catch {
    return null;
  }
}

/** A same-site path to return to after the sign-in; anything else becomes "/". */
export function safeNext(next: string | null): string {
  return next && next.startsWith('/') && !next.startsWith('//') && !next.startsWith('/\\') && !next.startsWith('/auth/')
    ? next
    : '/';
}

export function allowedEmails(env: AuthEnv): Set<string> {
  return new Set(
    (env.ALLOWED_EMAILS ?? '')
      .split(',')
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  );
}

// MARK: Plumbing

const redirectUri = (url: URL) => `${url.origin}/auth/callback`;

function decodeNext(encoded: string | undefined): string | null {
  try {
    return encoded ? new TextDecoder().decode(fromBase64url(encoded)) : null;
  } catch {
    return null;
  }
}

/**
 * A link to a recording's audio that needs no sign-in and works until it expires: ElevenLabs
 * fetches the audio by it (`/audio/<id>?expires=<Unix seconds>&signature=…`).
 */
export async function signedAudioPath(id: string, secret: string, expiresAt: number): Promise<string> {
  const expires = Math.floor(expiresAt / 1000);
  const signature = await crypto.subtle.sign('HMAC', await hmacKey(secret), encoder.encode(`audio:${id}:${expires}`));
  return `/audio/${id}?expires=${expires}&signature=${base64url(new Uint8Array(signature))}`;
}

export async function audioLinkValid(id: string, expires: string, signature: string, secret: string | undefined, now: number): Promise<boolean> {
  if (!secret || !/^\d+$/.test(expires) || Number(expires) * 1000 <= now) return false;
  try {
    return await crypto.subtle.verify('HMAC', await hmacKey(secret), fromBase64url(signature), encoder.encode(`audio:${id}:${expires}`));
  } catch {
    return false;
  }
}

async function hmacKey(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}

function cookie(url: URL, name: string, value: string, path: string, maxAge: number): string {
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${name}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
}

function readCookie(request: Request, name: string): string | null {
  for (const part of (request.headers.get('cookie') ?? '').split(';')) {
    const [key, ...rest] = part.trim().split('=');
    if (key === name) return rest.join('=');
  }
  return null;
}

function safeEqual(a: string, b: string): boolean {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function randomToken(): string {
  return base64url(crypto.getRandomValues(new Uint8Array(24)));
}

function base64url(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, '+').replace(/_/g, '/'));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function text(body: string, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(`${body}\n`, { status, headers: { 'content-type': 'text/plain; charset=utf-8', ...headers } });
}

function json(value: unknown, status: number): Response {
  return new Response(JSON.stringify(value, null, 2), { status, headers: { 'content-type': 'application/json; charset=utf-8' } });
}
