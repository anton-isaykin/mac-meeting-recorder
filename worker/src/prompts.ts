// The prompts the worker gives to a language model, edited on the Prompts page. The text in the code
// is the default; D1 keeps only a prompt that was changed, so an improved default reaches everyone
// who did not write their own.
import { HttpError } from './http.ts';
import type { AppEnv } from './http.ts';

const FOLLOW_UP = `Write the follow-up message I send after a call, so that we both have in writing what we agreed on, who does it and by when.

WHO IT IS FOR
The message goes from me to the recipient named with the call. If the recipient is one person, write to that person directly ("you") and keep only what concerns them: what they took on, what I promised them, the decisions that affect them, and what others took on that they depend on. If the recipient is everyone, name the owner of every point.

WHAT GOES IN
- Commitments: somebody said they will do a specific thing, or was asked to and agreed.
- Decisions: a choice that was made, with the numbers, names and conditions that matter.
- Open questions: only those we explicitly agreed to come back to.
Do not leave out any commitment or decision that concerns the recipient, however briefly it was mentioned. Leave out small talk, opinions, ideas nobody took on, background, and things already done.

If something was changed later in the call, only the final version counts. If it was cancelled, it is out.

WHO AND WHEN
- Every action has an owner. Never guess one: if it was not said who does it, write that the owner is still to be agreed.
- Give the deadline when one was said. Turn "today", "tomorrow" or "by Friday" into a date, counting from the day of the call ("Fri 11 Dec", "пт 11 дек", in the language of the message). Keep a vague deadline as vague as it was ("early January"). If there was none, do not add one.
- Keep conditions: "if legal approves" is part of the promise.

PROVE EVERY POINT BEFORE YOU WRITE
First go through the whole call from the first line to the last and list every point you are considering, including those settled in two words in the middle of another topic ("can you call them?" "sure"). Then go through it once more for the ones you passed over. For each point find the exact words in the transcript that prove it, and check:
1. Did the owner themselves commit, or clearly agree when asked? Somebody else saying "Maria will do it" is not Maria's commitment unless she agreed.
2. Was it a commitment, not "maybe", "we could", "I'll think about it" or "it would be nice"?
3. Do the words prove the whole point: the action, the owner, the date, the amount?
4. Does nothing said later change or cancel it?
If the answer to any of these is no, correct the point so that it says only what was said, or drop it. When in doubt, leave it out: a missing point is easy to add, a promise nobody made is embarrassing. The proof is for checking only and never appears in the message.

HOW IT READS
- In the language the recipient mostly spoke in the call. In Russian, address one person with "ты" or "вы" as I did in the call.
- Plain text for a messenger or an email: no Markdown, no bold, no headings, no emoji, no subject line. Lists use "- ".
- Short: a greeting with the name, one line saying this is what we agreed on, then the points, one line each, starting with the action. Usually under 120 words; longer only if there are really that many points.
- To one person: group the points as theirs and mine ("You:", "Me:", in the language of the message), then decisions, if any. To everyone: group them by owner, mine under "Me". Skip empty groups.
- Deadline at the end of the line: "- send the signed contract, by Fri 11 Dec".
- Names as the transcript has them, no nicknames.
- Simple, warm, direct words and correct grammar, the way a native speaker would type it. No "it was a pleasure", no "as discussed", no summary of the conversation.
- End with one short line asking to correct me if I got something wrong. No signature.

If nothing was agreed, do not invent anything: write one or two sentences saying what we talked about and that there are no next steps.`;

/** Every prompt on the Prompts page, in its order. To add one: an entry here, and `promptText` where it is used. */
const PROMPTS = {
  'follow-up': {
    name: 'Follow-up after a call',
    description:
      'Writes the message for “Generate follow-up” on the page of a call. The worker adds the rest by itself: who it is from and to, the day of the call, and the transcript, marked off as data so that nothing said in a call can act as an instruction.',
    text: FOLLOW_UP,
  },
} as const;

export type PromptId = keyof typeof PROMPTS;

const MAX_PROMPT_CHARS = 50_000;

export interface PromptView {
  id: PromptId;
  name: string;
  description: string;
  text: string;
  defaultText: string;
  /** When it was changed (UTC); null: it is the default. */
  updatedAt: string | null;
}

/** GET /api/prompts. */
export async function listPrompts(env: AppEnv): Promise<PromptView[]> {
  const { results } = await env.DB.prepare('SELECT id, text, updated_at AS updatedAt FROM prompts').all<{ id: string; text: string; updatedAt: string }>();
  return (Object.keys(PROMPTS) as PromptId[]).map((id) => view(id, results.find((r) => r.id === id) ?? null));
}

/** PUT /api/prompts/:id {"text"}. The default's own text is the same as a reset. */
export async function savePrompt(env: AppEnv, id: string, body: Record<string, unknown>): Promise<PromptView> {
  const known = promptId(id);
  const text = typeof body.text === 'string' ? body.text.replace(/\r\n/g, '\n').trim() : '';
  if (!text) throw new HttpError(400, 'The prompt is empty; reset it to go back to the default');
  if (text.length > MAX_PROMPT_CHARS) throw new HttpError(400, `The prompt is longer than ${MAX_PROMPT_CHARS} characters`);
  if (text === PROMPTS[known].text) return resetPrompt(env, id);
  const row = await env.DB.prepare(
    `INSERT INTO prompts (id, text) VALUES (?, ?)
     ON CONFLICT (id) DO UPDATE SET text = excluded.text, updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
     RETURNING text, updated_at AS updatedAt`,
  )
    .bind(known, text)
    .first<{ text: string; updatedAt: string }>();
  return view(known, row);
}

/** DELETE /api/prompts/:id: back to the default. */
export async function resetPrompt(env: AppEnv, id: string): Promise<PromptView> {
  const known = promptId(id);
  await env.DB.prepare('DELETE FROM prompts WHERE id = ?').bind(known).run();
  return view(known, null);
}

/** The text of a prompt as it is now. */
export async function promptText(env: AppEnv, id: PromptId): Promise<string> {
  const row = await env.DB.prepare('SELECT text FROM prompts WHERE id = ?').bind(id).first<{ text: string }>();
  return row?.text ?? PROMPTS[id].text;
}

export const defaultPrompt = (id: PromptId): string => PROMPTS[id].text;

function view(id: PromptId, row: { text: string; updatedAt: string } | null): PromptView {
  const { name, description, text } = PROMPTS[id];
  return { id, name, description, text: row?.text ?? text, defaultText: text, updatedAt: row?.updatedAt ?? null };
}

function promptId(value: string): PromptId {
  if (!Object.hasOwn(PROMPTS, value)) throw new HttpError(404, `No prompt ${value}`);
  return value as PromptId;
}
