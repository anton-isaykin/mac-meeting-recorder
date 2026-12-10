// The MCP server at /mcp: read-only tools over the recordings, for Claude, ChatGPT and other MCP clients.
//
// Stateless Streamable HTTP: every POST carries one JSON-RPC message (or a batch) and is answered with
// application/json; there are no sessions and no server-sent events (GET answers 405). It speaks both
// eras of the protocol: a client that opens with `initialize` (2025-11-25 and older) and one that
// names its version in every request (2026-07-28, with `server/discover`). The extra fields the newer
// revision wants on every result (`resultType`, `_meta` with the server's info) are harmless to older
// clients, so every answer carries them.
//
// Access is checked before a request gets here (src/oauth.ts): an OAuth token this worker issued after
// a Google sign-in, or the app's bearer token.
import { allowedEmails } from './auth.ts';
import { HttpError } from './http.ts';
import type { AppEnv } from './http.ts';
import { isId } from './ids.ts';
import { listPeople } from './people.ts';
import { dialogueOf, getRecording, nameKey, speakersOf, storedWords } from './store.ts';
import { callStart, localStart } from './time.ts';

export const MODERN_VERSION = '2026-07-28';
/** Revisions that open with `initialize`, newest first. */
export const LEGACY_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const SERVER_INFO = { name: 'meeting-recorder', title: 'Meeting Recorder', version: '1.0.0' };
/** How long a client may keep the tool list (the tools change only with a deploy). */
const CACHE_MS = 60 * 60 * 1000;

const INSTRUCTIONS = `Recorded calls (Zoom, Google Meet, Teams, Slack and others) with their transcripts.
list_calls finds calls by dates, by a person who spoke, by app or by words in the title; list_people gives
everyone's names; get_transcript returns what was said in one call, turn by turn ("Name: words").
Times are the clock of the place where the call was recorded, with its UTC offset.`;

/** Who the token belongs to: a Google account, or null for the app's bearer token. */
export interface McpProps {
  email: string | null;
}

type Json = Record<string, unknown>;
type RpcId = string | number | null;

class RpcError extends Error {
  readonly code: number;
  readonly data: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/** A tool's own failure: answered as a result with `isError`, which the model reads and can act on. */
class ToolError extends Error {}

export async function handleMcp(request: Request, env: AppEnv, props: McpProps | undefined): Promise<Response> {
  if (request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { allow: 'POST' } });
  }
  // The token outlives the sign-in: an email taken off ALLOWED_EMAILS loses access at once.
  if (!props || (props.email !== null && !allowedEmails(env).has(props.email))) {
    return Response.json(rpcError(null, -32001, 'This account has no access any more'), { status: 403 });
  }
  const version = request.headers.get('mcp-protocol-version');
  if (version && version !== MODERN_VERSION && !LEGACY_VERSIONS.includes(version)) {
    return Response.json(unsupportedVersion(null, version), { status: 400 });
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return Response.json(rpcError(null, -32700, 'The body must be JSON-RPC'), { status: 400 });
  }
  const batch = Array.isArray(body);
  const replies: Json[] = [];
  for (const message of batch ? (body as unknown[]) : [body]) {
    const reply = await handleMessage(message, env);
    if (reply) replies.push(reply);
  }
  // Only notifications (or responses) came: nothing to answer.
  if (replies.length === 0) return new Response(null, { status: 202 });
  if (batch) return Response.json(replies);
  const reply = replies[0];
  const error = reply.error as { code: number } | undefined;
  // The 2026-07-28 revision answers protocol errors with an HTTP error status too.
  const status = !error || version !== MODERN_VERSION ? 200 : error.code === -32601 ? 404 : 400;
  return Response.json(reply, { status });
}

async function handleMessage(message: unknown, env: AppEnv): Promise<Json | null> {
  if (!isObject(message)) return rpcError(null, -32600, 'Invalid request');
  if (typeof message.method !== 'string') {
    // A response to a request of ours (we send none), or garbage.
    return 'result' in message || 'error' in message ? null : rpcError(idOf(message.id), -32600, 'Invalid request');
  }
  if (message.id === undefined) return null; // a notification
  const id = idOf(message.id);
  const params = isObject(message.params) ? message.params : {};
  try {
    const result = await dispatch(message.method, params, env);
    return { jsonrpc: '2.0', id, result: { resultType: 'complete', ...result, _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO } } };
  } catch (error) {
    if (error instanceof RpcError) return rpcError(id, error.code, error.message, error.data);
    console.error('MCP request failed:', error);
    return rpcError(id, -32603, String(error));
  }
}

async function dispatch(method: string, params: Json, env: AppEnv): Promise<Json> {
  switch (method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return {
        protocolVersion: LEGACY_VERSIONS.includes(requested) ? requested : LEGACY_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      };
    }
    case 'server/discover':
      return {
        supportedVersions: [MODERN_VERSION, ...LEGACY_VERSIONS],
        capabilities: { tools: {} },
        instructions: INSTRUCTIONS,
        ttlMs: CACHE_MS,
        cacheScope: 'public',
      };
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS, ttlMs: CACHE_MS, cacheScope: 'public' };
    case 'tools/call': {
      const name = typeof params.name === 'string' ? params.name : '';
      const run = RUNNERS[name];
      if (!run) throw new RpcError(-32602, `Unknown tool: ${name || '(none)'}`);
      const args = isObject(params.arguments) ? params.arguments : {};
      try {
        return { content: [{ type: 'text', text: await run(env, args) }], isError: false };
      } catch (error) {
        if (error instanceof ToolError || error instanceof HttpError) {
          return { content: [{ type: 'text', text: error.message }], isError: true };
        }
        throw error;
      }
    }
    default:
      throw new RpcError(-32601, `Method not found: ${method}`);
  }
}

// MARK: Tools

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const TOOLS = [
  {
    name: 'list_calls',
    title: 'List calls',
    description:
      'Lists recorded calls, newest first: id, title, when it started (the clock where it was recorded, with its UTC offset), ' +
      'app, length, who spoke and whether the transcript is ready. Filters combine: dates, a person who spoke in the call, ' +
      'the app, words in the title. Read a call with get_transcript and its id.',
    inputSchema: {
      type: 'object',
      properties: {
        from: {
          type: 'string',
          description:
            'Only calls on or after this day, YYYY-MM-DD (the calendar day where the call was recorded), ' +
            'or since this moment, an ISO 8601 time with its zone (2026-12-07T09:00:00+01:00).',
        },
        to: {
          type: 'string',
          description: 'Only calls on or before this day, YYYY-MM-DD, or until this moment (ISO 8601 with its zone).',
        },
        person: {
          type: 'string',
          description:
            'Only calls in which this person spoke: their name or a part of it (any case), or their id from list_people (per_...). ' +
            '"me" is the owner of the recordings.',
        },
        app: { type: 'string', description: 'Only calls in this app, or apps whose name contains this: Zoom, Meet, Teams, Slack...' },
        title: { type: 'string', description: 'Only calls whose title contains this text (any case).' },
        limit: { type: 'integer', minimum: 1, maximum: 200, default: 50, description: 'How many calls to return.' },
        offset: { type: 'integer', minimum: 0, default: 0, description: 'How many calls to skip, to page through a long list.' },
      },
      additionalProperties: false,
    },
    annotations: { title: 'List calls', ...READ_ONLY },
  },
  {
    name: 'list_people',
    title: 'List people',
    description:
      'Everyone heard in the calls whose voice is known: id, name, whether it is the owner of the recordings ("me"), ' +
      'in how many calls they spoke and when last. Use a name or id with list_calls to find their calls.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'List people', ...READ_ONLY },
  },
  {
    name: 'get_transcript',
    title: 'Get a call transcript',
    description:
      'The full transcript of one call as plain text, turn by turn: the speaker\'s name, a colon and what they said, ' +
      'one turn per paragraph, without timings. A short header gives the title, start, app, length and the people in it.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string', description: 'The call\'s id from list_calls (rec_...).' } },
      required: ['id'],
      additionalProperties: false,
    },
    annotations: { title: 'Get a call transcript', ...READ_ONLY },
  },
];

const RUNNERS: Record<string, (env: AppEnv, args: Json) => Promise<string>> = {
  list_calls: listCalls,
  list_people: async (env) => {
    const people = (await listPeople(env))
      .filter((p) => p.recordings > 0 || p.isMe)
      .map((p) => ({ id: p.id, name: p.displayName, ...(p.isMe ? { isMe: true } : {}), calls: p.recordings, lastCall: p.lastHeard }));
    return JSON.stringify({ people }, null, 2);
  },
  get_transcript: getTranscript,
};

/** The day a call started on the clock where it was recorded, in SQL: "2026-12-07". */
const LOCAL_DAY = `date(r.started_at, printf('%+d minutes', r.utc_offset_minutes))`;

async function listCalls(env: AppEnv, args: Json): Promise<string> {
  const where: string[] = [];
  const binds: unknown[] = [];
  const from = dayOrMoment(args.from, 'from');
  const to = dayOrMoment(args.to, 'to');
  if (from) {
    where.push('day' in from ? `${LOCAL_DAY} >= ?` : 'r.started_at >= ?');
    binds.push('day' in from ? from.day : from.utc);
  }
  if (to) {
    where.push('day' in to ? `${LOCAL_DAY} <= ?` : 'r.started_at <= ?');
    binds.push('day' in to ? to.day : to.utc);
  }

  let matchedPeople: string[] | undefined;
  const person = text(args.person);
  if (person) {
    const people = await matchPeople(env, person);
    if (people.length === 0) {
      throw new ToolError(`Nobody is called "${person}". list_people gives everyone's names.`);
    }
    matchedPeople = people.map((p) => p.name);
    where.push(
      `EXISTS (SELECT 1 FROM recording_speakers rs WHERE rs.recording_id = r.id AND rs.person_id IN (SELECT value FROM json_each(?)))`,
    );
    binds.push(JSON.stringify(people.map((p) => p.id)));
  }

  const { results } = await env.DB.prepare(
    `SELECT r.id, r.title, r.app, r.started_at, r.utc_offset_minutes, r.duration_seconds, r.status
     FROM recordings r ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY r.started_at DESC`,
  )
    .bind(...binds)
    .all<{ id: string; title: string | null; app: string | null; started_at: string; utc_offset_minutes: number; duration_seconds: number | null; status: string }>();

  // App and title in JavaScript: SQLite lowercases only ASCII, titles are often in other scripts.
  const app = text(args.app);
  const title = text(args.title);
  const rows = results.filter((r) => contains(r.app, app) && contains(r.title, title));
  const limit = clampInt(args.limit, 1, 200, 50);
  const offset = clampInt(args.offset, 0, Number.MAX_SAFE_INTEGER, 0);
  const page = rows.slice(offset, offset + limit);
  const speakers = await speakersOfCalls(env, page.map((r) => r.id));

  const calls = page.map((r) => {
    const voices = speakers.get(r.id) ?? [];
    const unknown = voices.filter((v) => v.unknown).length;
    return {
      id: r.id,
      title: r.title,
      startedAt: localStart(r.started_at, r.utc_offset_minutes),
      app: r.app,
      duration: r.duration_seconds === null ? null : callLength(r.duration_seconds),
      people: [...new Set(voices.filter((v) => v.name !== null).map((v) => v.name!))],
      ...(unknown ? { unknownVoices: unknown } : {}),
      transcript: TRANSCRIPT_STATES[r.status] ?? r.status,
    };
  });
  const next = offset + page.length < rows.length ? offset + page.length : null;
  return JSON.stringify(
    { total: rows.length, ...(matchedPeople ? { person: matchedPeople } : {}), calls, ...(next !== null ? { nextOffset: next } : {}) },
    null,
    2,
  );
}

const TRANSCRIPT_STATES: Record<string, string> = {
  transcribed: 'ready',
  transcribing: 'in progress',
  uploaded: 'not transcribed',
  failed: 'failed',
};

/** The people `query` names: an id, "me", or everyone whose name contains it. */
async function matchPeople(env: AppEnv, query: string): Promise<{ id: string; name: string }[]> {
  const people = await listPeople(env);
  if (isId(query, 'per')) return people.filter((p) => p.id === query).map((p) => ({ id: p.id, name: p.displayName }));
  const key = nameKey(query);
  return people
    .filter((p) => (p.isMe && (key === 'me' || key === 'я')) || (p.name !== null && nameKey(p.name).includes(key)))
    .map((p) => ({ id: p.id, name: p.displayName }));
}

/** The voices of these recordings, loudest first: their person's name, or null with whether it waits for one. */
async function speakersOfCalls(env: AppEnv, ids: string[]): Promise<Map<string, { name: string | null; unknown: boolean }[]>> {
  const byCall = new Map<string, { name: string | null; unknown: boolean }[]>();
  if (ids.length === 0) return byCall;
  const { results } = await env.DB.prepare(
    `SELECT rs.recording_id AS recordingId, rs.match, p.name, p.is_me AS isMe
     FROM recording_speakers rs LEFT JOIN people p ON p.id = rs.person_id
     WHERE rs.recording_id IN (SELECT value FROM json_each(?)) ORDER BY rs.words DESC`,
  )
    .bind(JSON.stringify(ids))
    .all<{ recordingId: string; match: string; name: string | null; isMe: number | null }>();
  for (const r of results) {
    const name = r.name ?? (r.isMe === 1 ? 'Me' : null);
    const list = byCall.get(r.recordingId) ?? [];
    list.push({ name, unknown: name === null && (r.match === 'unknown' || r.match === 'skipped') });
    byCall.set(r.recordingId, list);
  }
  return byCall;
}

async function getTranscript(env: AppEnv, args: Json): Promise<string> {
  const id = text(args.id);
  if (!id || !isId(id, 'rec')) throw new ToolError('Give a call id from list_calls, like "rec_1xagMG9f3J".');
  const recording = await getRecording(env.DB, id);
  if (!recording) throw new ToolError(`There is no call ${id}. list_calls gives the ids.`);
  const [speakers, words] = await Promise.all([speakersOf(env.DB, id), storedWords(env.FILES, id)]);

  const start = localStart(recording.started_at, recording.utc_offset_minutes);
  const facts = [
    `${start.slice(0, 10)} ${start.slice(11, 16)} (UTC${start.slice(19)})`,
    recording.app,
    recording.duration_seconds === null ? null : callLength(recording.duration_seconds),
  ].filter(Boolean);
  const header = [recording.title ?? 'Untitled call', facts.join(' · ')];

  if (words === null) {
    const state =
      recording.status === 'transcribing'
        ? 'Not transcribed yet: the transcription is running.'
        : recording.status === 'failed'
          ? `The transcription failed${recording.error ? `: ${recording.error}` : '.'}`
          : 'Not transcribed yet.';
    return [...header, '', state].join('\n');
  }
  const turns = speakerTurns(dialogueOf(words, speakers).turns);
  const people = [...new Set(turns.map((t) => t.name))];
  if (people.length) header.push(`People: ${people.join(', ')}`);
  const body = turns.length ? turns.map((t) => `${t.name}: ${t.text}`).join('\n\n') : '(no speech recognized)';
  return [...header, '', body].join('\n');
}

// MARK: Pure helpers (unit-tested)

/** Turns joined while the same name speaks (two voices can be one person). */
export function speakerTurns(turns: { name: string; text: string }[]): { name: string; text: string }[] {
  const out: { name: string; text: string }[] = [];
  for (const turn of turns) {
    const last = out.at(-1);
    if (last && last.name === turn.name) last.text = `${last.text} ${turn.text}`;
    else out.push({ name: turn.name, text: turn.text });
  }
  return out;
}

/** How long a call was, for reading: "45 s", "47 min", "1 h 05 min". */
export function callLength(seconds: number): string {
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${String(minutes % 60).padStart(2, '0')} min`;
}

/** A date filter: a calendar day ("2026-12-07") or a moment with its zone, as UTC. */
export function dayOrMoment(value: unknown, field: string): { day: string } | { utc: string } | null {
  const raw = text(value);
  if (!raw) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(raw)) {
    const parsed = new Date(`${raw}T00:00:00Z`);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(raw)) return { day: raw };
  }
  const moment = callStart(raw, Number.POSITIVE_INFINITY);
  if (moment) return { utc: moment.utc };
  throw new ToolError(`"${field}" must be a day, YYYY-MM-DD, or an ISO 8601 time with its zone, like 2026-12-07T09:00:00+01:00.`);
}

function contains(value: string | null, query: string | null): boolean {
  if (!query) return true;
  return value !== null && nameKey(value).includes(nameKey(query));
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : fallback;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function isObject(value: unknown): value is Json {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function idOf(value: unknown): RpcId {
  return typeof value === 'string' || typeof value === 'number' ? value : null;
}

function rpcError(id: RpcId, code: number, message: string, data?: unknown): Json {
  return { jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } };
}

function unsupportedVersion(id: RpcId, requested: string): Json {
  return rpcError(id, -32022, 'Unsupported protocol version', { supported: [MODERN_VERSION, ...LEGACY_VERSIONS], requested });
}
