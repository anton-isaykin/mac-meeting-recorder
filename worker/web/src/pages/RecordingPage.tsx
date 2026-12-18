import { ChevronDown, ChevronUp, Pencil, Trash2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import { api, audioUrl, sampleUrl, startTranscription } from '@/api';
import type { Person, PersonRef, RecordingDetail, Speaker } from '@/api';
import { ErrorNote, Muted, Notice, PageTitle, PlayButton, Section, Time } from '@/components/common';
import { CopyButton } from '@/components/CopyButton';
import { FollowUp } from '@/components/FollowUp';
import { PersonPicker } from '@/components/PersonPicker';
import { AddToElevenLabs, AddingNote, SamplePlayer, addLine, useNaming, voiceKey } from '@/components/voices';
import type { Adding } from '@/components/voices';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { MATCH_HINTS, MATCH_LABELS, clockAt, duration, fileSize, money, plural, shortError, whenAbsolute } from '@/lib/format';
import { useData } from '@/lib/useData';
import { cn } from '@/lib/utils';

export function RecordingPage() {
  const { id = '' } = useParams();
  // A recording being transcribed, or its follow-up being written, changes by itself: check again every 5 s until it is done.
  const recording = useData(() => api.recording(id), [id], {
    pollMs: 5_000,
    poll: (r) => r.status === 'transcribing' || Object.values(r.followUps).some((f) => f.status === 'writing'),
  });
  const people = useData(api.people);
  const [note, setNote] = useState<string | null>(null);
  const data = recording.data;
  // The server's answer to a change has the voices as they are now: no need to load the recording again.
  const { set } = recording;
  const reloadPeople = people.reload;
  const naming = useNaming((recordingId, speakers) => {
    set((r) => (r.id === recordingId ? { ...r, speakers } : r));
    reloadPeople();
  }, (problem) => setNote(addLine(problem)));
  // The dialogue with the voices' names as they are now.
  const dialogue = useMemo(() => {
    if (!data) return [];
    const names = new Map(data.speakers.map((s) => [s.label, s.name]));
    return data.dialogue.map((line) => ({ ...line, name: names.get(line.label) ?? line.name }));
  }, [data]);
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
              {dialogue.length > 0 && <CopyButton text={dialogue.map((line) => `${line.name}: ${line.text}`).join('\n')} label="Copy transcript" />}
              <DeleteRecordingButton recording={data} />
            </div>
          </PageTitle>
          <ErrorNote error={data.error} />
          <TranscriptionState recording={data} onStarted={recording.reload} />
          <Notice text={note} onClose={() => setNote(null)} />
          {/* The whole call; the times in the transcript jump to their place. */}
          <audio ref={player} controls preload="metadata" src={audioUrl(data.id)} className="mb-7 h-10 w-full" aria-label="The whole recording" />
          <Voices
            key={data.id}
            recording={data}
            people={people.data ?? []}
            naming={naming}
            onChange={(speakers) => {
              set((r) => ({ ...r, speakers }));
              reloadPeople();
            }}
            onReload={recording.reload}
            onNote={setNote}
          />
          {data.status === 'transcribed' && dialogue.length > 0 && (
            <FollowUp key={`follow-up ${data.id}`} recording={data} onChange={(followUps) => set((r) => ({ ...r, followUps }))} />
          )}
          <Section title="Transcript">
            <Dialogue recording={data} lines={dialogue} onSeek={seek} />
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
function TranscriptionState({ recording, onStarted }: { recording: RecordingDetail; onStarted: () => void }) {
  const [error, setError] = useState<string | null>(null);
  if (recording.status === 'transcribed') return null;
  const start = async () => {
    setError(null);
    setError(await startTranscription(recording.id));
    onStarted();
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

type Naming = ReturnType<typeof useNaming>;

/**
 * Who speaks in the recording. Only the voices that wait for a name are listed, each with a sample to
 * hear and a field for the name; everyone else is one line, until "Show all voices" opens the whole
 * table, where a name can be changed. A recording with every voice named has just that line.
 */
function Voices({
  recording,
  people,
  naming,
  onChange,
  onReload,
  onNote,
}: {
  recording: RecordingDetail;
  people: Person[];
  naming: Naming;
  /** The recording's voices after a change. */
  onChange: (speakers: Speaker[]) => void;
  /** Loads the recording again, after a change that did not answer with its voices. */
  onReload: () => void;
  onNote: (text: string) => void;
}) {
  const speakers = recording.speakers;
  const [open, setOpen] = useState(false);
  // Which sample of a voice was heard last: that one goes to ElevenLabs.
  const [samples, setSamples] = useState<Record<string, number>>({});
  // The voice with a profile whose name is being changed.
  const [editing, setEditing] = useState<string | null>(null);
  const table = useRef<HTMLDivElement>(null);
  const unknown = speakers.filter((s) => s.match === 'unknown');

  // After a voice is named or skipped, the next one's name field is ready to type in.
  const waiting = unknown.length;
  const waitingBefore = useRef(waiting);
  useEffect(() => {
    if (waiting > 0 && waiting < waitingBefore.current) table.current?.querySelector<HTMLInputElement>('[data-unknown] input')?.focus();
    waitingBefore.current = waiting;
  }, [waiting]);

  if (speakers.length === 0) return null;
  const sample = (s: Speaker) => samples[s.label] ?? 0;
  const name = (s: Speaker, ref: PersonRef) => naming.name(recording.id, s.label, ref, sample(s));
  // A change that is one quick request; what goes wrong is said at the top of the page.
  const change = async (request: Promise<{ speakers: Speaker[] }>) => {
    try {
      onChange((await request).speakers);
    } catch (error) {
      onNote(shortError(error instanceof Error ? error.message : String(error)));
    }
  };
  const skipAll = async () => {
    try {
      await api.skipVoices(unknown.map((s) => ({ recordingId: recording.id, label: s.label })));
      // The rows go at once; what the voices are called now comes with the recording.
      onChange(speakers.map((s) => (s.match === 'unknown' ? { ...s, match: 'skipped' } : s)));
      onReload();
    } catch (error) {
      onNote(shortError(error instanceof Error ? error.message : String(error)));
    }
  };

  const rows = open ? speakers : unknown;
  return (
    <Section title="Voices">
      {rows.length > 0 && (
        <div ref={table}>
          <Table stack>
            <TableHeader>
              <TableRow>
                <TableHead className="w-0 pr-0">
                  <span className="sr-only">Listen</span>
                </TableHead>
                <TableHead className="w-full">Voice</TableHead>
                {open && <TableHead>Matched</TableHead>}
                {open && <TableHead className="hidden text-right sm:table-cell">Words</TableHead>}
                <TableHead className="hidden text-right sm:table-cell">Speech</TableHead>
                <TableHead className="sm:min-w-[17rem]">Who is it</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((s) => {
                const mic = s.micShare === null ? '' : ` · ${Math.round(s.micShare * 100)}% of the speech on the microphone`;
                const adding = voiceKey(recording.id, s.label) in naming.adding;
                // A voice that can still go to ElevenLabs has samples to choose from.
                const choosable = s.voiceId === null && s.match !== 'minor' && s.match !== 'skipped';
                const field = (s.match !== 'skipped' && s.voiceId === null) || editing === s.label;
                const faint = s.match === 'unknown' || s.match === 'skipped' || (s.match === 'minor' && s.personId === null);
                return (
                  <TableRow key={s.label} data-unknown={s.match === 'unknown' ? '' : undefined}>
                    <TableCell className="pr-0">
                      {choosable ? (
                        <SamplePlayer
                          recordingId={recording.id}
                          label={s.label}
                          name={s.name}
                          sample={sample(s)}
                          onSample={(n) => setSamples((all) => ({ ...all, [s.label]: n }))}
                        />
                      ) : (
                        // A voice of short remarks has no piece long enough to be a sample.
                        s.match !== 'minor' && <PlayButton src={sampleUrl(recording.id, s.label)} label={s.name} />
                      )}
                    </TableCell>
                    <TableCell className={cn('font-medium max-sm:flex-1', faint && 'text-muted-foreground')} title={s.label}>
                      {s.name}
                      {s.isMe && s.named && (
                        <Badge variant="outline" className="ml-2 font-normal">
                          you
                        </Badge>
                      )}
                    </TableCell>
                    {open && (
                      <TableCell className="text-muted-foreground" title={`${MATCH_HINTS[s.match] ?? s.match}${mic}`}>
                        {MATCH_LABELS[s.match] ?? s.match}
                      </TableCell>
                    )}
                    {open && <TableCell className="hidden text-right tabular-nums sm:table-cell">{s.words}</TableCell>}
                    <TableCell className="hidden text-right tabular-nums sm:table-cell">{duration(s.seconds)}</TableCell>
                    {/* On a phone a field takes a line of its own; a lone button stays on the name's line. */}
                    <TableCell className={cn(field && 'max-sm:basis-full')}>
                      {s.match === 'skipped' && (
                        <Button type="button" variant="ghost" size="sm" className="h-9 px-2 sm:h-7" onClick={() => change(api.skipVoice(recording.id, s.label, false))}>
                          Name it after all
                        </Button>
                      )}
                      {s.match !== 'skipped' && s.voiceId === null && s.personId === null && (
                        <div className="flex items-center gap-1">
                          <PersonPicker key={s.name} people={people} action="Name" label={`Who is ${s.name}`} onSubmit={(ref) => name(s, ref)} />
                          {s.match === 'unknown' && (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              className="h-9 shrink-0 px-2 sm:h-7"
                              title="Several people under one label, or nobody worth naming: stop offering this voice"
                              onClick={() => change(api.skipVoice(recording.id, s.label, true))}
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
                            adding={adding}
                            onAdd={() => void naming.register(recording.id, s.label, sample(s), s.name)}
                          />
                          {!adding && (s.match === 'manual' || s.match === 'minor') && (
                            <>
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                className="h-9 shrink-0 px-2 sm:h-7"
                                title="Take the name off this voice"
                                onClick={() => change(api.unnameVoice(recording.id, s.label))}
                              >
                                Remove name
                              </Button>
                              <PersonPicker
                                key={s.name}
                                people={people}
                                initialName={s.name}
                                action="Change"
                                label={`Who is ${s.name}`}
                                onSubmit={(ref) => name(s, ref)}
                              />
                            </>
                          )}
                        </div>
                      )}
                      {s.voiceId !== null &&
                        (editing === s.label ? (
                          <div className="flex items-center gap-1">
                            <PersonPicker
                              people={people}
                              initialName={s.name}
                              action="Change"
                              label={`Who is ${s.name}`}
                              onSubmit={async (ref) => {
                                await name(s, ref);
                                setEditing(null);
                              }}
                            />
                            <Button type="button" variant="ghost" size="sm" className="h-9 shrink-0 px-2 sm:h-7" onClick={() => setEditing(null)}>
                              Cancel
                            </Button>
                          </div>
                        ) : (
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="h-9 px-2 text-muted-foreground sm:h-7"
                            title="Not them? Say whose voice this is: it gets a profile of its own in ElevenLabs"
                            onClick={() => setEditing(s.label)}
                          >
                            Change
                          </Button>
                        ))}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
      <div className={cn('flex flex-wrap items-center gap-x-3 gap-y-1 text-sm', rows.length > 0 && 'mt-2')}>
        {!open && <VoicesLine speakers={speakers} also={unknown.length > 0} />}
        <AddingLine recordingId={recording.id} adding={naming.adding} speakers={open ? [] : speakers} />
        <Button type="button" variant="ghost" size="sm" className="h-7 gap-1 px-2 text-muted-foreground" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? <ChevronUp /> : <ChevronDown />}
          {open ? 'Show less' : 'Show all voices'}
        </Button>
        {unknown.length > 1 && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="ml-auto h-7 px-2"
            title="Leave all the voices that wait for a name unnamed: they are not offered again and not added to ElevenLabs"
            onClick={skipAll}
          >
            Skip all {unknown.length}
          </Button>
        )}
      </div>
    </Section>
  );
}

/** Everyone in the recording who needs no decision, in one line: "Anton, Maria · 2 voices of short remarks". */
function VoicesLine({ speakers, also }: { speakers: Speaker[]; also: boolean }) {
  const names = [...new Set(speakers.filter((s) => s.personId !== null && s.match !== 'skipped').map((s) => s.name))];
  const short = speakers.filter((s) => s.match === 'minor' && s.personId === null).length;
  const skipped = speakers.filter((s) => s.match === 'skipped').length;
  const parts = [
    names.join(', '),
    short > 0 ? `${plural(short, 'voice')} of short remarks` : '',
    skipped > 0 ? `${skipped} left unnamed` : '',
  ].filter(Boolean);
  if (parts.length === 0) return null;
  return (
    <span className="text-muted-foreground">
      {also ? 'Also heard: ' : ''}
      {parts.join(' · ')}
    </span>
  );
}

/** The voices of this recording on their way to ElevenLabs that have no row on screen to say so. */
function AddingLine({ recordingId, adding, speakers }: { recordingId: string; adding: Adding; speakers: Speaker[] }) {
  const who = speakers.filter((s) => voiceKey(recordingId, s.label) in adding).map((s) => s.name);
  return who.length > 0 ? <AddingNote who={[...new Set(who)].join(', ')} /> : null;
}

function Dialogue({
  recording,
  lines,
  onSeek,
}: {
  recording: RecordingDetail;
  /** The turns, with the voices' names as they are now. */
  lines: RecordingDetail['dialogue'];
  onSeek: (seconds: number) => void;
}) {
  if (lines.length === 0) {
    return <Muted>{recording.transcript === null ? 'Not transcribed yet.' : 'No speech recognized.'}</Muted>;
  }
  const unknown = new Set(recording.speakers.filter((s) => s.match === 'unknown' || s.match === 'skipped').map((s) => s.label));
  // On a wide screen three columns: the time (which plays from there), the name, the words. On a
  // phone there is no room for columns: the name on a line of its own, the words under it as a
  // paragraph, and no times.
  return (
    <div className="space-y-5 sm:grid sm:grid-cols-[auto_auto_minmax(0,1fr)] sm:items-baseline sm:gap-y-2 sm:space-y-0 sm:text-sm sm:leading-6">
      {lines.map((line, i) => (
        <div key={i} className="sm:contents">
          <button
            type="button"
            onClick={() => onSeek(line.start)}
            className="hidden justify-self-start rounded-sm pr-3 text-xs text-muted-foreground tabular-nums outline-none hover:text-foreground hover:underline focus-visible:ring-2 focus-visible:ring-ring sm:block"
            title={`Play from here (${duration(line.start)} into the call)`}
          >
            {clockAt(recording.startedAt, line.start) ?? duration(line.start)}
          </button>
          <div className={cn('text-sm font-semibold sm:pr-4 sm:font-medium sm:whitespace-nowrap', unknown.has(line.label) && 'text-muted-foreground')}>
            {line.name}
          </div>
          <p className="mt-1 max-w-[72ch] text-base leading-7 [overflow-wrap:anywhere] sm:mt-0 sm:text-sm sm:leading-6">{line.text}</p>
        </div>
      ))}
    </div>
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
