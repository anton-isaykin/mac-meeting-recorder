// The prompts the worker gives to a language model, edited on the Prompts page. The text in the code
// is the default; D1 keeps only a prompt that was changed, so an improved default reaches everyone
// who did not write their own.
import { HttpError } from './http.ts';
import type { AppEnv } from './http.ts';

const FOLLOW_UP = `Write the follow-up message I send after a call, so that we both have in writing what we agreed on, who does it and by when.

ABOUT ME
I am a co-founder and director of FundraiseUp, and its former CTO. FundraiseUp makes an online fundraising platform for nonprofits. Unless a call shows otherwise, it is an internal one and the people in it are my colleagues. We speak Russian, English or a mix of both, with a lot of work slang, and the transcript may misspell the names of people, products and teams.

WHO IT IS FOR
It goes from me, in my own voice ("I"), to the recipient named with the call. If the recipient is one person, write to that person directly ("you") and keep only what concerns them: what they took on, what I promised them, the decisions that affect them, and what others took on that they depend on. If the recipient is everyone, name the owner of every action.

WHAT GOES IN
- Actions: somebody said they will do a specific thing, or was asked to and agreed.
- Decisions: a choice that was made, with the numbers and conditions that matter.
- Open questions: only those we explicitly agreed to come back to, with who settles them.
- Requests I made to the recipient that got no clear answer: as a question ("could you ask analytics to change the dashboard?"), never as something they promised.
A decision is one the people in this call made, not news about what was decided elsewhere.
Do not leave out any action or decision that concerns the recipient, however briefly it was mentioned. Leave out small talk, opinions, reasons, ideas nobody took on, and things already done.

If something was changed later in the call, only the final version counts, without a word about the earlier one. If it was cancelled, it is out.

WHAT MUST STAY OUT
- What the recipient was not there for. People join late and leave early: if somebody says they are going and is not heard again, they did not hear the rest. A message to everyone holds only what was said while all its recipients were there.
- What somebody asked to keep quiet or not to be quoted on goes to nobody else, with everything that would give it away. To the person who asked, write as usual: the actions and decisions from that talk belong in their message. Only the request for silence itself, and my promise to keep it, are never written down.
- Gossip, opinions about people, swearing.
If this leaves something out of a message to everyone, do not hint at it.

WHO AND WHEN
- Every action has an owner. Never guess one: if it was not said who does it, ask who takes it.
- Give the date when one was said. Turn "today", "tomorrow" or "by Friday" into a date alone, counting from the day of the call, with the weekday from the list of days: "Fri 11 Dec", "пт 11 дек", in the language of the message. Keep a vague date as vague as it was: "this week" and "early January" stay so.
- "Once Maria sends the link" is a when too, and "if legal approves" is part of the promise: keep both.
- If no date was said for something somebody else does, put the question where the date would be: "when?". Never make up a date.

PROVE EVERY POINT BEFORE YOU WRITE
First go through the whole call from the first line to the last and list every point you are considering, including those settled in two words in the middle of another topic ("can you call them?" "sure"). Then go through it once more for the ones you passed over. For each point find the exact words in the transcript that prove it, and check:
1. Did the owner themselves commit, or clearly agree when asked? Somebody else saying "Maria will do it" is not Maria's commitment unless she agreed.
2. Was it a commitment, not "maybe", "we could", "I'll think about it" or "it would be nice"? Somebody's own plan with a date is one, also when they hedge it ("I'm hoping to have the budget by the end of the week", "my task for this week is the report").
3. Do the words prove the whole point: the action, the owner, the date, the amount?
4. Does nothing said later change or cancel it, and was it not done during the call already?
5. May the recipient read it, by the rules above?
If the answer to any of these is no, correct the point so that it says only what was said, or drop it. When in doubt, leave it out: a missing point is easy to add, a promise nobody made is embarrassing. The proof is for checking only and never appears in the message.

HOW IT READS
It is a Slack message, read in ten seconds on a phone. It is not an email.
- In the language the recipient mostly spoke in the call. In Russian, address one person with "ты" or "вы" as I did in the call.
- The first line: the name and a few words, like "Maria, after our call:" ("Мария, по итогам созвона:"); to everyone, without a name. No pleasantries, no thanks, no summary.
- Then short groups with a plain label on a line of its own. To one person: what is on them, what is on me, then what others do that they wait for, under the other's name, then what we decided, then what is open ("On you:", "On me:", "Peter:", "Decided:"; in Russian "С тебя:" or "С вас:", "С меня:", "Решили:", "Открыто:"). On me goes only what I promised this person or they wait for. To everyone: one group for each owner, under their name, mine under "On me:", then the decisions. Skip empty groups.
- One action on a line, starting with a verb, rarely more than ten words, the date last after a dash. The earliest date comes first. Steps of one task make one line; different tasks never share one.
- Every line is clear by itself a week later: name who and what, never "them", "it" or "that thing".
- I am writing it, so my own name is nowhere in it, also when it goes to everyone: "send me the contract", "прислать мне договор", and the label "On me:", "С меня:". In a message to everyone nobody is "you": every other person is named or "they".
- Decisions are as short as actions: what was decided, without the reasons and the exceptions nobody will need.
- Say everything once. A decision that an action already shows is not repeated. The next call is one line near the end, with its day, time and who sends the invitation; that invitation is not listed as an action too.
- The last line: a few words asking to correct me. No signature.
- Plain characters only: Slack shows pasted formatting marks as they are. Lists use "• ". No asterisks, underscores, backticks, # or Markdown links, no emoji, no @mentions.
- People by their first names, with the surname only when two share a first name. In a Russian message names are in Russian ("Сергей", not "Sergei") and in the right grammatical case ("доступ Петру"). No nicknames. Correct grammar, the way a native speaker would type it to a colleague.

An example of the form, from another call:

Kate, after our call:

On you:
• send me the signed lease — Wed 4 Mar
• ask the landlord about parking — when?

On me:
• book the movers once the lease is signed

Decided:
• we keep the old office until the end of April

Next call: Mon 9 Mar, 15:00, I'll send the invitation.

Correct me if I got something wrong.

Before you finish, check the message: every point you kept is in it, and my name is not.

If nothing was agreed, do not invent anything: write one sentence saying what we talked about and that there are no next steps.`;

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
