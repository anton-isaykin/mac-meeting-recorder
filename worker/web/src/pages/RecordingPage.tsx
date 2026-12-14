import { Check, Copy, Pencil, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { CHANGED, api, audioUrl, sampleUrl, startTranscription } from '@/api';
import type { Person, RecordingDetail, Speaker } from '@/api';
import { ErrorNote, Muted, Notice, PageTitle, PlayButton, Section, Time } from '@/components/common';
import { PersonPicker } from '@/components/PersonPicker';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { MATCH_HINTS, MATCH_LABELS, clockAt, duration, fileSize, money, shortError, whenAbsolute } from '@/lib/format';
import { useData } from '@/lib/useData';
import { cn } from '@/lib/utils';

export function RecordingPage() {
  const { id = '' } = useParams();
  // A recording being transcribed changes by itself: check again every 5 s until it is done.
  const recording = useData(() => api.recording(id), [id], {
    pollMs: 5_000,
    poll: (r) => r.status === 'transcribing',
  });
  const { reload } = recording;
  useEffect(() => {
    window.addEventListener(CHANGED, reload);
    return () => window.removeEventListener(CHANGED, reload);
  }, [reload]);
  const people = useData(api.people);
  const [note, setNote] = useState<string | null>(null);
  const data = recording.data;
  const player = useRef<HTMLAudioElement>(null);
  const seek = (seconds: number) => {
    const audio = player.current;
    if (!audio) return;
    audio.currentTime = Math.max(0, seconds - 0.5);
    void audio.play().catch(() => {});
  };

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
            title={<TitleEditor recording={data} onSaved={recording.reload} />}
            tabTitle={data.title ?? whenAbsolute(data.startedAt, data.id)}
            subtitle={
              <>
                <Time iso={data.startedAt} fallback={data.id} absolute />
                {[
                  data.app,
                  duration(data.durationSeconds),
                  data.audioBytes === null ? null : fileSize(data.audioBytes),
                  data.language?.toUpperCase(),
                  data.transcriptionCostUsd === null ? null : `transcribed for ${money(data.transcriptionCostUsd)}`,
                  data.status === 'transcribed' ? null : data.status,
                ]
                  .filter(Boolean)
                  .map((part) => ` · ${part}`)
                  .join('')}
              </>
            }
          >
            <div className="flex items-center gap-2">
              {data.transcript && <CopyButton text={data.transcript} />}
              <DeleteRecordingButton recording={data} />
            </div>
          </PageTitle>
          <ErrorNote error={data.error} />
          <TranscriptionState recording={data} />
          <Notice text={note} onClose={() => setNote(null)} />
          {/* The whole call; the times in the transcript jump to their place. */}
          <audio ref={player} controls preload="metadata" src={audioUrl(data.id)} className="mb-7 h-10 w-full" aria-label="The whole recording" />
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
            <Dialogue recording={data} onSeek={seek} />
          </Section>
        </>
      )}
    </>
  );
}

/** The call's name as the page heading; the pencil turns it into a field (Enter saves, Escape cancels). */
function TitleEditor({ recording, onSaved }: { recording: RecordingDetail; onSaved: () => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!editing) {
    return (
      <span className="group inline-flex items-center gap-2">
        {recording.title ?? <span className="text-muted-foreground">Untitled call</span>}
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={() => {
            setValue(recording.title ?? '');
            setError(null);
            setEditing(true);
          }}
          title="Rename the call"
          aria-label="Rename the call"
          className="text-muted-foreground"
        >
          <Pencil />
        </Button>
      </span>
    );
  }

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      await api.rename(recording.id, value);
      setEditing(false);
      onSaved();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <form
      className="flex flex-wrap items-center gap-2 text-base font-normal"
      onSubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      <Input
        autoFocus
        value={value}
        maxLength={200}
        placeholder="Name of the call"
        aria-label="Name of the call"
        onChange={(e) => setValue(e.target.value)}
        onKeyDown={(e) => e.key === 'Escape' && setEditing(false)}
        className="w-[min(32rem,80vw)]"
        disabled={saving}
      />
      <Button type="submit" size="sm" disabled={saving}>
        Save
      </Button>
      <Button type="button" variant="ghost" size="sm" onClick={() => setEditing(false)} disabled={saving}>
        Cancel
      </Button>
      {error && <span className="w-full text-sm text-destructive">{shortError(error)}</span>}
    </form>
  );
}

/** Shown until the recording is transcribed: what is going on, or a button to start. */
function TranscriptionState({ recording }: { recording: RecordingDetail }) {
  const [error, setError] = useState<string | null>(null);
  if (recording.status === 'transcribed') return null;
  const start = async () => {
    setError(null);
    setError(await startTranscription(recording.id));
  };
  if (recording.status === 'transcribing') {
    return (
      <div role="status" className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md border bg-muted/50 px-3 py-2 text-sm">
        <span className="size-1.5 animate-pulse rounded-full bg-current" aria-hidden />
        <span className="flex-1">Being transcribed. You can leave this page: it goes on by itself.</span>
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
  const speakers = recording.speakers;
  if (speakers.length === 0) return null;
  const assign = async (s: Speaker, ref: Parameters<typeof api.assignVoice>[2]) =>
    onNamed((await api.assignVoice(recording.id, s.label, ref)).status);
  const skip = async (s: Speaker, on: boolean) => onNamed((await api.skipVoice(recording.id, s.label, on)).status);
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
                  {/* A voice of short remarks has no piece long enough to be a sample. */}
                  {s.match !== 'minor' && <PlayButton src={sampleUrl(recording.id, s.label)} label={s.name} />}
                </TableCell>
                <TableCell className={cn('font-medium', (s.match === 'unknown' || s.match === 'skipped' || (s.match === 'minor' && s.personId === null)) && 'text-muted-foreground')} title={s.label}>
                  {s.name}
                  {s.isMe && s.named && (
                    <Badge variant="outline" className="ml-2 font-normal">
                      you
                    </Badge>
                  )}
                </TableCell>
                <TableCell className="text-muted-foreground" title={`${MATCH_HINTS[s.match] ?? s.match}${mic}`}>
                  {MATCH_LABELS[s.match] ?? s.match}
                </TableCell>
                <TableCell className="hidden text-right tabular-nums sm:table-cell">{s.words}</TableCell>
                <TableCell className="hidden text-right tabular-nums sm:table-cell">{duration(s.seconds)}</TableCell>
                <TableCell>
                  {s.match === 'skipped' && (
                    <Button type="button" variant="ghost" size="sm" onClick={() => skip(s, false)}>
                      Name it after all
                    </Button>
                  )}
                  {s.match !== 'skipped' && s.voiceId === null && s.personId === null && (
                    <div className="flex items-center gap-1">
                      <PersonPicker
                        key={s.name}
                        people={people}
                        action="Name"
                        label={`Who is ${s.name}`}
                        onSubmit={(ref) => assign(s, ref)}
                      />
                      {s.match === 'unknown' && (
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          className="h-7 shrink-0 px-2"
                          title="Several people under one label, or nobody worth naming: stop offering this voice"
                          onClick={() => skip(s, true)}
                        >
                          Skip
                        </Button>
                      )}
                    </div>
                  )}
                  {s.voiceId === null && s.personId !== null && (
                    <div className="flex flex-wrap items-center gap-x-1 gap-y-1.5">
                      <AddToElevenLabs
                        tooShort={s.match === 'minor' || s.seconds < recording.minSpeechSeconds}
                        onAdd={() => assign(s, { personId: s.personId! })}
                      />
                      {(s.match === 'manual' || s.match === 'minor') && (
                        <>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-7 shrink-0 px-2"
                            title="Take the name off this voice"
                            onClick={async () => onNamed((await api.unnameVoice(recording.id, s.label)).status)}
                          >
                            Remove name
                          </Button>
                          <PersonPicker
                            key={s.name}
                            people={people}
                            initialName={s.name}
                            action="Change"
                            label={`Who is ${s.name}`}
                            onSubmit={(ref) => assign(s, ref)}
                          />
                        </>
                      )}
                    </div>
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

function Dialogue({ recording, onSeek }: { recording: RecordingDetail; onSeek: (seconds: number) => void }) {
  if (recording.dialogue.length === 0) {
    return <Muted>{recording.transcript === null ? 'Not transcribed yet.' : 'No speech recognized.'}</Muted>;
  }
  const unknown = new Set(recording.speakers.filter((s) => s.match === 'unknown' || s.match === 'skipped').map((s) => s.label));
  return (
    <Table bare className="leading-6">
      <TableBody>
        {recording.dialogue.map((line, i) => (
          <TableRow key={i} className="border-0 hover:bg-transparent">
            <TableCell className="h-auto w-0 py-1 pr-3 pl-0 align-top">
              <button
                type="button"
                onClick={() => onSeek(line.start)}
                className="rounded-sm text-xs text-muted-foreground tabular-nums outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                title={`Play from here (${duration(line.start)} into the call)`}
              >
                {clockAt(recording.startedAt, line.start) ?? duration(line.start)}
              </button>
            </TableCell>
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

function DeleteRecordingButton({ recording }: { recording: RecordingDetail }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const what = recording.title ? `“${recording.title}”` : `the recording of ${whenAbsolute(recording.startedAt, recording.id)}`;
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        className="text-muted-foreground hover:text-destructive"
        disabled={busy}
        title={error ?? 'Delete this recording'}
        onClick={async () => {
          const question =
            `Delete ${what}?\n\n` +
            'The audio, the transcript and who spoke in it are removed from the server. People and ElevenLabs profiles stay. ' +
            'The file on your Mac is not touched. This cannot be undone.';
          if (!confirm(question)) return;
          setBusy(true);
          setError(null);
          try {
            await api.deleteRecording(recording.id);
            navigate('/');
          } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
            setBusy(false);
          }
        }}
      >
        <Trash2 />
        Delete
      </Button>
      {error && <span className="text-sm text-destructive">{shortError(error)}</span>}
    </>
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
