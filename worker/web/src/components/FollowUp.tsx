import { useState } from 'react';
import { Link } from 'react-router';
import { api } from '@/api';
import type { FollowUp as FollowUpData, FollowUps, RecordingDetail, Speaker } from '@/api';
import { CopyButton } from '@/components/CopyButton';
import { Section, Time } from '@/components/common';
import { Button } from '@/components/ui/button';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { plural, shortError } from '@/lib/format';

const EVERYONE = 'all';

/**
 * The message to send after the call, for one person of it or for everyone. Each recipient has a
 * follow-up of their own; writing it again replaces that one.
 */
export function FollowUp({ recording, onChange }: { recording: RecordingDetail; onChange: (followUps: FollowUps) => void }) {
  const people = recipients(recording.speakers);
  const { followUps } = recording;
  const [chosen, setChosen] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);

  // With one other person in the call there is nobody to choose between.
  const options = people.length === 1 ? people : [...people, { label: EVERYONE, labels: [EVERYONE], name: 'Everyone' }];
  // At first: the one written last, otherwise the person who spoke the most.
  const latest = options
    .filter((o) => entryOf(followUps, o.labels))
    .sort((a, b) => entryOf(followUps, b.labels)!.requestedAt.localeCompare(entryOf(followUps, a.labels)!.requestedAt))[0];
  const to = options.find((o) => o.label === chosen) ?? latest ?? options[0];
  const entry = entryOf(followUps, to.labels);
  const writing = asking || entry?.status === 'writing';
  const whom = to.label === EVERYONE ? 'everyone' : to.name;

  const generate = async () => {
    setChosen(to.label);
    setError(null);
    setAsking(true);
    try {
      onChange((await api.requestFollowUp(recording.id, to.label)).followUps);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setAsking(false);
    }
  };

  const problem = error ?? (entry?.status === 'failed' ? (entry.error ?? 'It could not be written') : null);
  return (
    <Section title="Follow-up">
      <div className="flex flex-wrap items-center gap-2">
        {options.length > 1 && (
          <Select
            value={to.label}
            onValueChange={(label) => {
              setChosen(label);
              setError(null);
            }}
          >
            <SelectTrigger size="sm" className="max-w-64" aria-label="Who the follow-up is for">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {options.map((o) => (
                <SelectItem key={o.label} value={o.label}>
                  {o.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
        <Button size="sm" variant={entry?.text ? 'outline' : 'default'} onClick={generate} disabled={writing}>
          {writing ? 'Writing…' : entry?.text ? 'Generate again' : `Generate follow-up for ${whom}`}
        </Button>
        {entry?.text && !writing && <CopyButton text={entry.text} label="Copy" />}
        <Link
          to="/prompts"
          className="ml-auto rounded-sm text-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          Edit the prompt
        </Link>
      </div>
      {writing && (
        <p role="status" className="mt-2 text-sm text-muted-foreground">
          Takes up to a minute or two. You can leave this page: it goes on by itself.
        </p>
      )}
      {problem && !writing && (
        <p role="alert" title={problem} className="mt-2 text-sm [overflow-wrap:anywhere] text-destructive">
          Could not write it: {shortError(problem)}
        </p>
      )}
      {entry?.text && <Message entry={entry} text={entry.text} faded={writing} />}
    </Section>
  );
}

function Message({ entry, text, faded }: { entry: FollowUpData; text: string; faded: boolean }) {
  const points = entry.points ?? [];
  const unproven = points.filter((p) => !p.proven).length;
  return (
    <div className={faded ? 'opacity-50' : undefined}>
      <div className="mt-3 max-w-[72ch] rounded-md border px-4 py-3 text-sm leading-6 [overflow-wrap:anywhere] whitespace-pre-wrap">{text}</div>
      {unproven > 0 && (
        <p className="mt-2 text-sm text-amber-700 dark:text-amber-400">
          {plural(unproven, 'point')} could not be matched to the exact words of the call. Check before sending.
        </p>
      )}
      <div className="mt-2 text-sm text-muted-foreground">
        {points.length > 0 && (
          <details open={unproven > 0}>
            <summary className="w-fit cursor-pointer rounded-sm outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
              What was said: proof of {plural(points.length, 'point')} (not part of the message)
            </summary>
            <ul className="mt-2 max-w-[72ch] space-y-3">
              {points.map((point, i) => (
                <li key={i}>
                  <span className="text-foreground">{point.text}</span>
                  {!point.proven && <span className="text-amber-700 dark:text-amber-400"> (not found word for word)</span>}
                  {point.quotes.map((quote, j) => (
                    <span key={j} className="block">
                      {quote.speaker}: “{quote.words}”
                    </span>
                  ))}
                </li>
              ))}
            </ul>
          </details>
        )}
        {entry.writtenAt && (
          <p className="mt-1">
            Written <Time iso={entry.writtenAt} />
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * Who a follow-up can go to: everyone heard but you, the most talkative first. A person filed under
 * several voices is one; voices of short remarks and those left unnamed are nobody in particular.
 */
function recipients(speakers: Speaker[]): { label: string; labels: string[]; name: string }[] {
  const found = new Map<string, { label: string; labels: string[]; name: string }>();
  for (const s of speakers) {
    if (s.isMe || s.match === 'skipped' || (s.match === 'minor' && s.personId === null)) continue;
    const key = s.personId ?? s.label;
    const known = found.get(key);
    if (known) known.labels.push(s.label);
    else found.set(key, { label: s.label, labels: [s.label], name: s.name });
  }
  return [...found.values()];
}

/** A follow-up is kept under the voice it was written for, which may since have become one of a person's several. */
function entryOf(followUps: FollowUps, labels: string[]): FollowUpData | undefined {
  return labels.map((label) => followUps[label]).find((entry) => entry !== undefined);
}
