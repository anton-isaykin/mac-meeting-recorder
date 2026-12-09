import { Check, Copy } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router';
import { CHANGED, api, isTranscribingHere, sampleUrl, startTranscription } from '@/api';
import type { Person, RecordingDetail, Speaker } from '@/api';
import { ErrorNote, Muted, Notice, PageTitle, PlayButton, Section, Time } from '@/components/common';
import { PersonPicker } from '@/components/PersonPicker';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { MATCH_HINTS, MATCH_LABELS, duration, shortError, whenAbsolute } from '@/lib/format';
import { useData } from '@/lib/useData';
import { cn } from '@/lib/utils';

export function RecordingPage() {
  const { id = '' } = useParams();
  // A recording being transcribed changes by itself: check again every 5 s until it is done.
  const recording = useData(() => api.recording(id), [id], {
    pollMs: 5_000,
    poll: (r) => r.status === 'transcribing' || isTranscribingHere(r.id),
  });
  const { reload } = recording;
  useEffect(() => {
    window.addEventListener(CHANGED, reload);
    return () => window.removeEventListener(CHANGED, reload);
  }, [reload]);
  const people = useData(api.people);
  const [note, setNote] = useState<string | null>(null);
  const data = recording.data;

  return (
    <>
      <p className="mb-3 text-sm">
        <Link to="/" className="rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          ← Recordings
        </Link>
      </p>
      <ErrorNote error={recording.error} />
      {!data && !recording.error && <Muted>Loading…</Muted>}
      {data && (
        <>
          <PageTitle
            title={<Time iso={data.startedAt} fallback={data.id} absolute />}
            tabTitle={whenAbsolute(data.startedAt, data.id)}
            subtitle={[data.app, duration(data.durationSeconds), data.language?.toUpperCase(), data.status === 'transcribed' ? null : data.status]
              .filter(Boolean)
              .join(' · ')}
          >
            {data.transcript && <CopyButton text={data.transcript} />}
          </PageTitle>
          <ErrorNote error={data.error} />
          <TranscriptionState recording={data} />
          <Notice text={note} onClose={() => setNote(null)} />
          <Voices
            recording={data}
            people={people.data ?? []}
            onNamed={(status) => {
              setNote(status);
              recording.reload();
              people.reload();
            }}
          />
          <Section title="Transcript">
            <Dialogue recording={data} />
          </Section>
        </>
      )}
    </>
  );
}

/** Shown until the recording is transcribed: what is going on, or a button to start. */
function TranscriptionState({ recording }: { recording: RecordingDetail }) {
  const [error, setError] = useState<string | null>(null);
  if (recording.status === 'transcribed') return null;
  const here = isTranscribingHere(recording.id);
  const start = async () => {
    setError(null);
    setError(await startTranscription(recording.id));
  };
  if (here || recording.status === 'transcribing') {
    return (
      <div role="status" className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border bg-muted/50 px-3 py-2 text-sm">
        <span className="size-1.5 animate-pulse rounded-full bg-current" aria-hidden />
        <span className="flex-1">
          {here ? 'Transcribing. Keep this tab open until it finishes: closing it stops the transcription.' : 'Being transcribed.'}
        </span>
        {!here && (
          <Button variant="outline" size="xs" onClick={start} title="If it has been stuck for more than 30 minutes">
            Start again
          </Button>
        )}
        {error && <p className="w-full text-destructive">{shortError(error)}</p>}
      </div>
    );
  }
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border px-3 py-2 text-sm">
      <span className="flex-1">{recording.status === 'failed' ? 'The transcription failed.' : 'Not transcribed yet.'}</span>
      <Button size="xs" onClick={start}>
        {recording.status === 'failed' ? 'Try again' : 'Transcribe'}
      </Button>
      {error && <p className="w-full text-destructive">{shortError(error)}</p>}
    </div>
  );
}

function Voices({ recording, people, onNamed }: { recording: RecordingDetail; people: Person[]; onNamed: (status: string) => void }) {
  const speakers = recording.speakers.filter((s) => s.match !== 'minor');
  if (speakers.length === 0) return null;
  const assign = async (s: Speaker, ref: Parameters<typeof api.assignVoice>[2]) =>
    onNamed((await api.assignVoice(recording.id, s.label, ref)).status);
  return (
    <Section title="Voices">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead className="w-0 pr-0">
              <span className="sr-only">Listen</span>
            </TableHead>
            <TableHead className="w-full">Voice</TableHead>
            <TableHead>Matched</TableHead>
            <TableHead className="hidden text-right sm:table-cell">Words</TableHead>
            <TableHead className="hidden text-right sm:table-cell">Speech</TableHead>
            <TableHead className="min-w-[17rem]">Who is it</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {speakers.map((s) => {
            const mic = s.micShare === null ? '' : ` · ${Math.round(s.micShare * 100)}% of the speech on the microphone`;
            return (
              <TableRow key={s.label}>
                <TableCell className="pr-0">
                  <PlayButton src={sampleUrl(recording.id, s.label)} label={s.name} />
                </TableCell>
                <TableCell className={cn('font-medium', s.match === 'unknown' && 'text-muted-foreground')} title={s.label}>
                  {s.name}
                </TableCell>
                <TableCell className="text-muted-foreground" title={`${MATCH_HINTS[s.match] ?? s.match}${mic}`}>
                  {MATCH_LABELS[s.match] ?? s.match}
                </TableCell>
                <TableCell className="hidden text-right tabular-nums sm:table-cell">{s.words}</TableCell>
                <TableCell className="hidden text-right tabular-nums sm:table-cell">{duration(s.seconds)}</TableCell>
                <TableCell>
                  {s.anonymous && s.personId === null && (
                    <PersonPicker
                      key={s.name}
                      people={people}
                      action="Name"
                      label={`Who is ${s.name}`}
                      onSubmit={(ref) => assign(s, ref)}
                    />
                  )}
                  {s.anonymous && s.personId !== null && (
                    <AddToElevenLabs
                      tooShort={s.seconds < recording.minSpeechSeconds}
                      onAdd={() => assign(s, { personId: s.personId! })}
                    />
                  )}
                </TableCell>
              </TableRow>
            );
          })}
        </TableBody>
      </Table>
    </Section>
  );
}

/** For a voice with a name here but no profile in the speaker library. */
export function AddToElevenLabs({ tooShort, onAdd }: { tooShort: boolean; onAdd: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (tooShort) {
    return (
      <span className="text-muted-foreground" title="ElevenLabs needs a few seconds of this voice speaking alone">
        Too short for ElevenLabs
      </span>
    );
  }
  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <Button
        size="sm"
        variant="outline"
        className="h-7 px-2.5"
        disabled={busy}
        title="Add this voice to the ElevenLabs speaker library, so future calls recognize it"
        onClick={async () => {
          setBusy(true);
          setError(null);
          try {
            await onAdd();
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
          } finally {
            setBusy(false);
          }
        }}
      >
        {busy ? 'Adding…' : 'Add to ElevenLabs'}
      </Button>
      {error && <span className="text-xs whitespace-normal text-destructive">{error}</span>}
    </span>
  );
}

function Dialogue({ recording }: { recording: RecordingDetail }) {
  if (recording.dialogue.length === 0) {
    return <Muted>{recording.transcript === null ? 'Not transcribed yet.' : 'No speech recognized.'}</Muted>;
  }
  const unknown = new Set(recording.speakers.filter((s) => s.match === 'unknown').map((s) => s.label));
  return (
    <Table bare className="leading-6">
      <TableBody>
        {recording.dialogue.map((line, i) => (
          <TableRow key={i} className="border-0 hover:bg-transparent">
            <TableCell
              className={cn('h-auto w-0 py-1 pr-4 pl-0 align-top font-medium', unknown.has(line.label) && 'text-muted-foreground')}
            >
              {line.name}
            </TableCell>
            <TableCell className="h-auto py-1 pl-0 whitespace-normal">
              <div className="max-w-[72ch]">{line.text}</div>
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function CopyButton({ text }: { text: string }) {
  const [state, setState] = useState<'idle' | 'copied' | 'failed'>('idle');
  useEffect(() => {
    if (state === 'idle') return;
    const timer = setTimeout(() => setState('idle'), 1500);
    return () => clearTimeout(timer);
  }, [state]);
  return (
    <Button
      variant="outline"
      size="sm"
      onClick={() => {
        navigator.clipboard.writeText(text).then(
          () => setState('copied'),
          () => setState('failed'),
        );
      }}
    >
      {state === 'copied' ? <Check /> : <Copy />}
      {state === 'copied' ? 'Copied' : state === 'failed' ? 'Could not copy' : 'Copy transcript'}
    </Button>
  );
}
