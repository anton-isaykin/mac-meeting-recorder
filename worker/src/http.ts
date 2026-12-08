// Shared bits of the HTTP layer.
import type { AuthEnv } from './auth.ts';

export type AppEnv = Env & AuthEnv;

/** An error that becomes `{"error": message}` with this status. */
export class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 411 | 413 | 415 | 422 | 500 | 502 | 503,
    message: string,
  ) {
    super(message);
  }
}

export const ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export const audioKey = (id: string) => `audio/${id}.m4a`;
export const levelsKey = (id: string) => `levels/${id}.json`;
export const transcriptKey = (id: string) => `transcripts/${id}.json`;

/** `{"personId": N}` or `{"name": "..."}`, the way every "who is this" request names a person. */
export type PersonRef = { personId: number } | { name: string };

export function personRef(body: Record<string, unknown>): PersonRef {
  if (typeof body.personId === 'number' && Number.isInteger(body.personId)) return { personId: body.personId };
  if (typeof body.name === 'string' && body.name.trim()) return { name: body.name.trim() };
  throw new HttpError(400, 'Send {"personId": N} or {"name": "..."}');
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
