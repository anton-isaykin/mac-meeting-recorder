// Shared bits of the HTTP layer.
import type { AuthEnv } from './auth.ts';
import { isId } from './ids.ts';

export type AppEnv = Env & AuthEnv;

/** An error that becomes `{"error": message}` with this status. */
export class HttpError extends Error {
  // A plain field, not a parameter property: `node --test` only strips types.
  readonly status: 400 | 401 | 403 | 404 | 409 | 411 | 413 | 415 | 422 | 500 | 502 | 503;
  constructor(status: HttpError['status'], message: string) {
    super(message);
    this.status = status;
  }
}

/** The macOS app's id for a recording (`source_id`): the call's start in UTC, "20261207T213452Z". */
export const SOURCE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

// Files in R2: everything of a recording under its id, and the samples of voice profiles.
export const audioKey = (recordingId: string) => `recordings/${recordingId}/audio`;
/** Loudness of both channels, sent by the app; tells which voice is on the microphone. */
export const levelsKey = (recordingId: string) => `recordings/${recordingId}/levels.json`;
/** The words of the transcript with their timings: the only copy of what was said. */
/** The transcripts of a long recording's pieces, kept until all of them are done. */
export const piecesPrefix = (recordingId: string) => `recordings/${recordingId}/pieces/`;
export const transcriptKey = (recordingId: string) => `recordings/${recordingId}/transcript.json`;
/** The exact sample a speaker library profile was registered from (ElevenLabs cannot give it back). */
export const profileSampleKey = (voiceId: string) => `voices/${voiceId}.aac`;

/** `{"personId": "per_..."}` or `{"name": "..."}`, the way every "who is this" request names a person. */
export type PersonRef = { personId: string } | { name: string };

export function personRef(body: Record<string, unknown>): PersonRef {
  if (isId(body.personId, 'per')) return { personId: body.personId };
  if (typeof body.name === 'string' && body.name.trim()) return { name: body.name.trim() };
  throw new HttpError(400, 'Send {"personId": "per_..."} or {"name": "..."}');
}

export async function readJson(request: Request): Promise<Record<string, unknown>> {
  try {
    const value = await request.json();
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, 'The body must be a JSON object');
}

export function parseJsonObject(text: string, field: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // fall through
  }
  throw new HttpError(400, `${field} must be a JSON object`);
}

export function str(value: unknown): string | null {
  return typeof value === 'string' && value ? value : null;
}
