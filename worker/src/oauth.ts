// OAuth for the MCP server: Claude, ChatGPT and other MCP clients connect to /mcp with a token this
// worker issues (OAuth 2.1 with PKCE, @cloudflare/workers-oauth-provider; its records are in D1, the
// table oauth_kv, see oauthStore.ts). A client registers itself (dynamic registration, or a Client ID Metadata Document),
// sends the user to /oauth/authorize, which needs the same Google sign-in as the interface, and shows
// what the client asks for; on "Allow" the client gets tokens for /mcp alone, read-only. A token
// lasts an hour and is refreshed; the grant lasts 30 days from its last use. The app's bearer token
// (INGEST_TOKEN) is accepted at /mcp too, for clients that send a fixed header (Claude Code).
//
//   /.well-known/oauth-protected-resource   what /mcp needs (RFC 9728), served by the library
//   /.well-known/oauth-authorization-server where to register, authorize, get tokens (RFC 8414)
//   POST /oauth/register                    dynamic client registration (RFC 7591)
//   GET|POST /oauth/authorize               the consent page (below)
//   POST /oauth/token                       tokens and their refresh
import { AuthorizationError, CimdFetchError, OAuthProvider } from '@cloudflare/workers-oauth-provider';
import type { AuthRequest, ConsentDescription, OAuthHelpers, RememberConsentOptions } from '@cloudflare/workers-oauth-provider';
import { isIngestToken } from './auth.ts';
import type { AppEnv } from './http.ts';
import { handleMcp } from './mcp.ts';
import type { McpProps } from './mcp.ts';
import { d1KeyValue } from './oauthStore.ts';

export const MCP_PATH = '/mcp';
/** The one scope: read the recordings, people and transcripts. */
export const READ_SCOPE = 'recordings:read';
const GRANT_IDLE_SECONDS = 30 * 24 * 3600;

/** What the library is given: the bindings, and its store (a key-value view of D1). */
export type ProviderEnv = AppEnv & { OAUTH_KV: KVNamespace };
/** The environment of the interface's handlers: the library adds its helpers. */
export type OAuthEnv = ProviderEnv & { OAUTH_PROVIDER: OAuthHelpers };

/** The bindings with the library's store added. */
export function withOAuthStore(env: AppEnv): ProviderEnv {
  return { ...env, OAUTH_KV: d1KeyValue(env.DB) };
}

/**
 * The worker's entry: /mcp with its token check, the OAuth endpoints, and everything else passed on
 * to `app`. One per origin, since the resource's URL is part of every token (localhost under wrangler dev).
 */
export function oauthProvider(origin: string, app: ExportedHandler<ProviderEnv>): OAuthProvider<ProviderEnv> {
  const resource = `${origin}${MCP_PATH}`;
  return new OAuthProvider<ProviderEnv>({
    apiRoute: MCP_PATH,
    apiHandler: {
      fetch: (request, env, ctx) => handleMcp(request, env, (ctx as unknown as { props?: McpProps }).props),
    },
    defaultHandler: app,
    authorizeEndpoint: '/oauth/authorize',
    tokenEndpoint: '/oauth/token',
    clientRegistrationEndpoint: '/oauth/register',
    // ChatGPT and newer clients identify themselves by a metadata document's URL instead of registering.
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [READ_SCOPE],
    requiredScopes: [READ_SCOPE],
    resourceMetadata: { resource, authorization_servers: [origin], resource_name: 'Meeting Recorder' },
    refreshTokenIdleTTL: GRANT_IDLE_SECONDS,
    resolveExternalToken: async ({ token, env }) =>
      isIngestToken(token, env) ? { props: { email: null } satisfies McpProps, audience: resource } : null,
  });
}

/** GET /oauth/authorize, signed in with Google: ask whether this client may read the recordings. */
export async function showConsent(request: Request, env: OAuthEnv, email: string | null): Promise<Response> {
  if (!email) return page('Sign in with Google', '<p>Connecting an app needs a Google sign-in, not the app\'s token.</p>', 403);
  const oauth = env.OAUTH_PROVIDER;
  try {
    const authRequest = await oauth.parseAuthRequest(request);
    const remember = await rememberConsent(env, email);
    if (await oauth.isConsentRemembered(request, authRequest, remember)) {
      const { redirectTo } = await grant(oauth, authRequest, email);
      return Response.redirect(redirectTo, 302);
    }
    const details = await oauth.describeConsent(authRequest);
    const consent = await oauth.beginConsent(authRequest);
    consent.headers.set('content-type', 'text/html; charset=utf-8');
    return new Response(consentPage(details, consent.handle, email), { headers: consent.headers });
  } catch (error) {
    return authorizationFailure(error);
  }
}

/** POST /oauth/authorize: Allow or Cancel. */
export async function answerConsent(request: Request, env: OAuthEnv, email: string | null): Promise<Response> {
  if (!email) return page('Sign in with Google', '<p>Connecting an app needs a Google sign-in.</p>', 403);
  const oauth = env.OAUTH_PROVIDER;
  try {
    const form = await request.formData();
    const handle = String(form.get('handle') ?? '');
    if (form.get('decision') !== 'allow') {
      const denied = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 302, headers: denied.headers });
    }
    const approved = await oauth.approveConsent(request, handle, { scope: [READ_SCOPE], remember: await rememberConsent(env, email) });
    const { redirectTo } = await grant(oauth, approved.request, email);
    approved.headers.set('location', redirectTo);
    console.log(`${email} connected an MCP client`);
    return new Response(null, { status: 302, headers: approved.headers });
  } catch (error) {
    return authorizationFailure(error);
  }
}

function grant(oauth: OAuthHelpers, request: AuthRequest, email: string) {
  return oauth.completeAuthorization({
    request,
    userId: encodeURIComponent(email),
    metadata: { email },
    scope: [READ_SCOPE],
    props: { email } satisfies McpProps,
  });
}

/** An approval is remembered for 30 days in a cookie signed with a key derived from SESSION_SECRET. */
async function rememberConsent(env: AppEnv, email: string): Promise<RememberConsentOptions> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`mcp-consent\n${env.SESSION_SECRET ?? ''}`));
  const secret = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { secret, subject: email };
}

function authorizationFailure(error: unknown): Response {
  // The client and its redirect address are verified: it hears about the error itself.
  if (error instanceof AuthorizationError && error.redirectTo) return Response.redirect(error.redirectTo, 302);
  if (error instanceof AuthorizationError) {
    return page('Could not connect', `<p>${escape(error.description)}</p><p>Start connecting again from the app.</p>`, 400);
  }
  if (error instanceof CimdFetchError) {
    return page('Could not connect', '<p>The app could not be verified: its description could not be read.</p>', 400);
  }
  throw error;
}

// MARK: Pages

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function consentPage(details: ConsentDescription, handle: string, email: string): string {
  const name = escape(details.clientName);
  const origin = details.clientDomain
    ? `Published by <strong>${escape(details.clientDomain)}</strong>.`
    : 'The app named itself; the name is not verified.';
  const loopback = details.redirectIsLoopback
    ? '<p class="warn">Access goes to an app on this computer. Allow only if you have just started connecting from it.</p>'
    : '';
  return html(
    `Connect ${name}`,
    `<h1>Connect ${name} to Meeting Recorder?</h1>
<p>It will be able to read your calls: their list, who spoke in them, and their transcripts. It cannot change or delete anything.</p>
<p class="muted">${origin} Access goes to <strong>${escape(details.redirectHost)}</strong>. Signed in as ${escape(email)}.</p>
${loopback}
<form method="post">
  <input type="hidden" name="handle" value="${escape(handle)}">
  <button name="decision" value="allow" class="primary" autofocus>Allow</button>
  <button name="decision" value="deny">Cancel</button>
</form>`,
  );
}

function page(title: string, body: string, status: number): Response {
  return new Response(html(escape(title), `<h1>${escape(title)}</h1>\n${body}`), {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" },
  });
}

function html(title: string, body: string): string {
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${title} · Meeting Recorder</title>
<style>
  :root { --fg: #18181b; --muted: #71717a; --border: #e4e4e7; --bg: #fff; --primary: #18181b; --on-primary: #fafafa; --warn: #b45309; }
  @media (prefers-color-scheme: dark) {
    :root { --fg: #fafafa; --muted: #a1a1aa; --border: #3f3f46; --bg: #09090b; --primary: #fafafa; --on-primary: #18181b; --warn: #fbbf24; }
  }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 15px/1.5 ui-sans-serif, system-ui, -apple-system, sans-serif; }
  main { max-width: 30rem; margin: 12vh auto 0; padding: 0 1.25rem; }
  h1 { font-size: 1.25rem; font-weight: 600; letter-spacing: -0.01em; margin: 0 0 0.75rem; }
  p { margin: 0 0 0.75rem; }
  .muted { color: var(--muted); font-size: 0.875rem; }
  .warn { color: var(--warn); font-size: 0.875rem; }
  form { display: flex; gap: 0.5rem; margin-top: 1.5rem; }
  button { font: inherit; font-size: 0.875rem; font-weight: 500; height: 2.25rem; padding: 0 1rem; border-radius: 0.375rem;
    border: 1px solid var(--border); background: transparent; color: var(--fg); cursor: pointer; }
  button.primary { background: var(--primary); color: var(--on-primary); border-color: var(--primary); }
  button:focus-visible { outline: 2px solid var(--muted); outline-offset: 2px; }
</style>
<main>
${body}
</main>
</html>
`;
}
