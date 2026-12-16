// The follow-up message of a call: written by Claude from the transcript when the user asks for it on
// the recording's page, for one person or for everyone. It is kept with the recording in D1
// (`recordings.follow_ups`); asking again replaces it. The work runs in the background
// (`FollowUpWorkflow`), since a long call takes the model a minute.
import Anthropic from '@anthropic-ai/sdk';
import { DRAFT_SCHEMA, EVERYONE, checkedPoints, correctionRequest, followUpRequest } from './followUpPrompt.ts';
import type { Draft, FollowUpCall, Point } from './followUpPrompt.ts';
import { HttpError } from './http.ts';
import type { AppEnv } from './http.ts';
import { promptText } from './prompts.ts';
import { requireRecording } from './recordings.ts';
import { dialogueOf, speakersOf, storedWords } from './store.ts';
import type { SpeakerView } from './store.ts';
import { localStart } from './time.ts';

/**
 * Compared in December 2026 on an invented 35-minute call with changed, cancelled, passed-on and quickly
 * made promises. With the default prompt it lost nothing and invented nothing in 6 runs of 6, like
 * Opus 5.5 at twice the price and GPT-6.2 Sol, which takes longer. The cheaper Haiku 5.5 lost a point
 * and GPT-6.1 Terra made agreements out of small talk.
 */
const MODEL = 'claude-sonnet-5-5';
const EFFORT = 'medium';
/** Thinking and the proofs count too: several times the length of the message. */
const MAX_TOKENS = 64_000;
/** One still marked as being written this long after it was asked for is treated as abandoned. */
const STALE_WRITING_MS = 30 * 60 * 1000;

export interface FollowUp {
  status: 'writing' | 'ready' | 'failed';
  /** When it was asked for (UTC); also tells one run from the next. */
  requestedAt: string;
  error?: string | null;
  /** The message. Stays while a new one is being written, or when that fails. */
  text?: string;
  /** What the message says, each point with the words of the call that prove it. Not part of the message. */
  points?: Point[];
  writtenAt?: string;
}

export type FollowUps = Record<string, FollowUp>;

/** A failure that asking again will not cure. */
export class FollowUpError extends Error {}

export function parseFollowUps(json: string | null): FollowUps {
  return json ? (JSON.parse(json) as FollowUps) : {};
}

/**
 * POST /api/recordings/:id/follow-up {"to": "speaker_1"} or {"to": "all"}: starts writing the follow-up
 * for that voice's person, or for everyone. Answers at once with the recording's follow-ups.
 */
export async function requestFollowUp(env: AppEnv, id: string, body: Record<string, unknown>): Promise<{ followUps: FollowUps }> {
  const recording = await requireRecording(env, id);
  if (!env.ANTHROPIC_API_KEY) throw new HttpError(503, 'ANTHROPIC_API_KEY is not set on the server');
  if (recording.status !== 'transcribed') throw new HttpError(409, 'The call is not transcribed yet');
  const to = typeof body.to === 'string' ? body.to : '';
  recipientOf(to, await speakersOf(env.DB, id));

  const followUps = parseFollowUps(recording.follow_ups);
  const now = followUps[to];
  if (now?.status === 'writing' && Date.now() - Date.parse(now.requestedAt) < STALE_WRITING_MS) return { followUps };
  const started: FollowUp = { status: 'writing', requestedAt: new Date().toISOString(), error: null };
  // A merge patch changes this recipient's entry alone and keeps its old text.
  await env.DB.prepare(`UPDATE recordings SET follow_ups = json_patch(COALESCE(follow_ups, '{}'), ?) WHERE id = ?`)
    .bind(JSON.stringify({ [to]: started }), id)
    .run();
  try {
    await env.FOLLOW_UP.create({ params: { id, to, requestedAt: started.requestedAt } });
  } catch (error) {
    await finish(env, id, to, started.requestedAt, { status: 'failed', error: 'Could not start writing it' });
    throw error;
  }
  return { followUps: { ...followUps, [to]: { ...now, ...started } } };
}

/** Writes one follow-up and stores it; run by `FollowUpWorkflow`. */
export async function writeFollowUp(env: AppEnv, id: string, to: string, requestedAt: string): Promise<void> {
  const recording = await requireRecording(env, id);
  const [speakers, words, prompt] = await Promise.all([speakersOf(env.DB, id), storedWords(env.FILES, id), promptText(env, 'follow-up')]);
  const { turns } = dialogueOf(words ?? [], speakers);
  if (turns.length === 0) throw new FollowUpError('Nobody said anything in this call');
  const started = Date.now();
  const { message, points } = await draft(env, prompt, {
    title: recording.title,
    startedAt: localStart(recording.started_at, recording.utc_offset_minutes),
    sender: speakers.find((s) => s.isMe)?.name ?? null,
    recipient: recipientOf(to, speakers),
    turns,
  });
  await finish(env, id, to, requestedAt, { status: 'ready', error: null, text: message, points, writtenAt: new Date().toISOString() });
  console.log(`Wrote a follow-up for ${id} in ${Math.round((Date.now() - started) / 1000)} s`);
}

export async function followUpFailed(env: AppEnv, id: string, to: string, requestedAt: string, message: string): Promise<void> {
  console.error(`The follow-up for ${id} failed: ${message}`);
  await finish(env, id, to, requestedAt, { status: 'failed', error: message });
}

/** Stores how a run ended, unless the call was transcribed again or another run was started meanwhile. */
async function finish(env: AppEnv, id: string, to: string, requestedAt: string, result: Partial<FollowUp>): Promise<void> {
  await env.DB.prepare(
    `UPDATE recordings SET follow_ups = json_patch(follow_ups, ?1)
     WHERE id = ?2 AND json_extract(follow_ups, '$."' || ?3 || '".requestedAt') = ?4`,
  )
    .bind(JSON.stringify({ [to]: result }), id, to, requestedAt)
    .run();
}

/** What the recipient is called in the transcript; null for everyone. */
function recipientOf(to: string, speakers: SpeakerView[]): string | null {
  if (to === EVERYONE) return null;
  const speaker = speakers.find((s) => s.label === to);
  if (!speaker) throw new HttpError(400, 'Send {"to": "<label of a voice in this call>"} or {"to": "all"}');
  if (speaker.isMe) throw new HttpError(400, 'A follow-up goes to somebody else, not to you');
  return speaker.name;
}

/**
 * Asks Claude for the message and checks the proof it gives: every quote must be in the transcript,
 * said by the person it names. If some are not, it gets one chance to correct itself; what is still
 * unproven then is stored as such, and the page says so.
 */
async function draft(env: AppEnv, prompt: string, call: FollowUpCall): Promise<{ message: string; points: Point[] }> {
  const client = new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  const { system, user } = followUpRequest(prompt, call);
  const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: 'user', content: user }];
  for (let attempt = 1; ; attempt++) {
    const answer = await ask(client, system, messages);
    const points = checkedPoints(answer.draft, call.turns);
    const unproven = points.filter((p) => !p.proven);
    if (unproven.length === 0 || attempt === 2) return { message: answer.draft.message.trim(), points };
    console.log(`${unproven.length} of ${points.length} points of a follow-up have quotes that are not in the transcript; asking again`);
    messages.push({ role: 'assistant', content: answer.content }, { role: 'user', content: correctionRequest(unproven) });
  }
}

async function ask(client: Anthropic, system: string, messages: Anthropic.Beta.BetaMessageParam[]): Promise<{ draft: Draft; content: Anthropic.Beta.BetaContentBlock[] }> {
  let response: Anthropic.Beta.BetaMessage;
  try {
    response = await client.beta.messages
      .stream({
        model: MODEL,
        max_tokens: MAX_TOKENS,
        system,
        messages,
        output_config: { effort: EFFORT, format: { type: 'json_schema', schema: DRAFT_SCHEMA } },
        // A call about medicine or security can trip a safety filter: another model answers then.
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
      })
      .finalMessage();
  } catch (error) {
    // A wrong key or a request it does not accept fails the same way again; the rest may pass.
    if (error instanceof Anthropic.APIError && error.status !== undefined && [400, 401, 403, 404, 413].includes(error.status)) {
      throw new FollowUpError(`Claude answered ${error.message}`);
    }
    throw error;
  }
  const { input_tokens, output_tokens } = response.usage;
  console.log(`${response.model}: ${input_tokens} tokens in, ${output_tokens} out`);
  if (response.stop_reason === 'refusal') throw new FollowUpError('Claude declined to write about this call');
  if (response.stop_reason !== 'end_turn') throw new Error(`Claude did not finish the answer (${response.stop_reason})`);
  const text = response.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
  return { draft: JSON.parse(text) as Draft, content: response.content };
}
