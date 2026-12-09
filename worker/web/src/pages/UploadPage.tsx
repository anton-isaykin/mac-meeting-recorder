import { FileAudio, Upload } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { startTranscription, uploadRecording } from '@/api';
import { ErrorNote, Muted, PageTitle } from '@/components/common';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { guessStart, mediaDuration } from '@/lib/fileStart';
import type { StartGuess } from '@/lib/fileStart';
import { duration } from '@/lib/format';
import { cn } from '@/lib/utils';
import { DEFAULT_ZONE, ZONES, wallTime, zoneLabel, zoneWithOffset, zonedIso, zonedToUtc } from '@/lib/zones';
import type { ZoneOption } from '@/lib/zones';

// .qta: what Voice Memos on a Mac hands over when a recording is dragged out of it.
const ACCEPT = '.m4a,.qta,.mp4,.mov,audio/mp4,audio/x-m4a,audio/quicktime,video/mp4,video/quicktime';
const EXTENSIONS = ['m4a', 'qta', 'mp4', 'mov'];
/** ElevenLabs takes files up to 3 GB. */
const MAX_BYTES = 3 * 1024 ** 3;

const fieldLabel = 'mb-1.5 block text-sm font-medium';

export function UploadPage() {
  const navigate = useNavigate();
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [length, setLength] = useState<number | null>(null);
  const [guess, setGuess] = useState<StartGuess | null>(null);
  const [date, setDate] = useState('');
  const [time, setTime] = useState('');
  const [zone, setZone] = useState(DEFAULT_ZONE);
  // A zone the file names that is not in the list (a recording made somewhere else).
  const [fileZone, setFileZone] = useState<ZoneOption | null>(null);
  const [title, setTitle] = useState('');
  // Until the date or time is typed, they show the guess from the file in whatever zone is picked.
  const [typed, setTyped] = useState(false);
  const [sending, setSending] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => () => abort.current?.abort(), []);

  useEffect(() => {
    if (!guess || typed) return;
    // An instant is shown on the clock of the picked zone; a bare date and time stay as the file has them.
    const wall = guess.ms !== null ? wallTime(guess.ms, zone) : guess.wall;
    if (!wall) return;
    setDate(wall.date);
    setTime(wall.time);
  }, [guess, zone, typed]);

  const zones = useMemo(() => (fileZone ? [...ZONES, fileZone] : ZONES), [fileZone]);

  async function pick(next: File | null) {
    setError(null);
    setFileError(null);
    setLength(null);
    setGuess(null);
    setFile(null);
    if (!next) return;
    const extension = next.name.split('.').pop()?.toLowerCase() ?? '';
    if (!EXTENSIONS.includes(extension)) {
      setFileError('Pick an .m4a, .qta, .mp4 or .mov file.');
      return;
    }
    if (next.size > MAX_BYTES) {
      setFileError('The file is larger than 3 GB, the most ElevenLabs takes.');
      return;
    }
    setFile(next);
    const [found, seconds] = await Promise.all([guessStart(next), mediaDuration(next)]);
    setLength(seconds);
    setGuess(found);
    if (found) setTyped(false);
    if (found?.ms != null && found.offsetMinutes !== null) {
      const named = zoneWithOffset(found.ms, found.offsetMinutes);
      setFileZone(ZONES.some((z) => z.zone === named.zone) ? null : named);
      setZone(named.zone);
    }
    if (found?.title) setTitle((current) => current || found.title!);
    if (!found && !typed) {
      setDate('');
      setTime('');
    }
  }

  const start = useMemo(() => zonedToUtc(date, time, zone), [date, time, zone]);
  // The form asks for minutes; the seconds of an untouched guess are kept.
  const seconds = guess?.ms != null && !typed ? guess.ms % 60_000 : 0;
  const startMs = start && 'ms' in start ? start.ms + seconds : null;
  const future = startMs !== null && startMs > Date.now() + 5 * 60_000;
  const ready = file !== null && startMs !== null && !future && sending === null;

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!file || startMs === null || !ready) return;
    setError(null);
    setSending(0);
    const controller = new AbortController();
    abort.current = controller;
    try {
      const id = await uploadRecording(
        file,
        {
          startedAt: zonedIso(startMs, zone),
          durationSeconds: length,
          app: guess?.app ?? (/zoom/i.test(file.name) ? 'Zoom' : 'Upload'),
          title,
        },
        setSending,
        controller.signal,
      );
      await startTranscription(id);
      navigate(`/recordings/${id}`);
    } catch (e) {
      if (!controller.signal.aborted) setError(e instanceof Error ? e.message : String(e));
      setSending(null);
    }
  }

  return (
    <>
      <p className="mb-3 text-sm">
        <Link to="/" className="rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring">
          ← Recordings
        </Link>
      </p>
      <PageTitle title="Upload a recording" subtitle="A Voice Memo (drag it here straight from the Voice Memos app) or a Zoom cloud recording, transcribed like the app’s calls." />
      <form onSubmit={submit} className="max-w-xl space-y-6">
        <div>
          <label htmlFor="file" className={fieldLabel}>
            File
          </label>
          <label
            htmlFor="file"
            className={cn(
              'flex cursor-pointer items-center gap-3 rounded-md border border-dashed px-4 py-4 text-sm hover:bg-accent/50',
              'has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring',
              sending !== null && 'pointer-events-none opacity-60',
            )}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              e.preventDefault();
              void pick(e.dataTransfer.files[0] ?? null);
            }}
          >
            <FileAudio className="size-5 shrink-0 text-muted-foreground" />
            {file ? (
              <span className="min-w-0">
                <span className="block truncate font-medium">{file.name}</span>
                <span className="text-muted-foreground">
                  {[fileSize(file.size), duration(length)].filter(Boolean).join(' · ')}
                </span>
              </span>
            ) : (
              <span className="text-muted-foreground">Choose a file or drop it here</span>
            )}
            <input
              id="file"
              type="file"
              accept={ACCEPT}
              className="sr-only"
              disabled={sending !== null}
              onChange={(e) => void pick(e.target.files?.[0] ?? null)}
            />
          </label>
          {fileError && <p className="mt-1.5 text-sm text-destructive">{fileError}</p>}
        </div>

        <div>
          <label htmlFor="title" className={fieldLabel}>
            Name of the call <span className="font-normal text-muted-foreground">(optional)</span>
          </label>
          <Input
            id="title"
            value={title}
            maxLength={200}
            placeholder="Weekly sync"
            onChange={(e) => setTitle(e.target.value)}
            disabled={sending !== null}
          />
        </div>

        <fieldset disabled={sending !== null}>
          <legend className={fieldLabel}>When the call started</legend>
          <div className="flex flex-wrap gap-2">
            <Input
              type="date"
              aria-label="Date"
              required
              value={date}
              onChange={(e) => {
                setTyped(true);
                setDate(e.target.value);
              }}
              className="w-auto"
            />
            <Input
              type="time"
              aria-label="Time (hours and minutes)"
              required
              step={60}
              value={time}
              onChange={(e) => {
                setTyped(true);
                setTime(e.target.value.slice(0, 5));
              }}
              className="w-auto"
            />
            <Select value={zone} onValueChange={setZone}>
              <SelectTrigger aria-label="Time zone" className="min-w-40">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {zones.map((z) => (
                  <SelectItem key={z.zone} value={z.zone}>
                    {z.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="mt-1.5 space-y-0.5 text-[13px] text-muted-foreground">
            {guess && !typed && <p>Filled in from {guess.source}.</p>}
            {start && 'error' in start && <p className="text-destructive">{start.error}.</p>}
            {future && <p className="text-destructive">That is in the future.</p>}
            {startMs !== null && !future && <Elsewhere ms={startMs} zone={zone} />}
          </div>
        </fieldset>

        <ErrorNote error={error} />
        <div className="flex items-center gap-3">
          <Button type="submit" disabled={!ready}>
            <Upload />
            Upload and transcribe
          </Button>
          {sending !== null && (
            <>
              <Progress share={sending} />
              <Button type="button" variant="ghost" size="sm" onClick={() => abort.current?.abort()}>
                Cancel
              </Button>
            </>
          )}
        </div>
        {sending === null && !file && <Muted>Transcription starts right after the upload and runs by itself: a minute or two per hour of audio.</Muted>}
      </form>
    </>
  );
}

/** The same moment on the clocks of the other zones, to check the time against. */
function Elsewhere({ ms, zone }: { ms: number; zone: string }) {
  const here = wallTime(ms, zone);
  const others = ZONES.filter((z) => z.zone !== zone).map((z) => {
    const w = wallTime(ms, z.zone);
    const day = w.date === here.date ? '' : ` ${shortDay(w.date)}`;
    return `${zoneLabel(z.zone)} ${w.time}${day}`;
  });
  return <p>Same moment: {others.join(' · ')}</p>;
}

function fileSize(bytes: number): string {
  return bytes < 1_048_576 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`;
}

function shortDay(isoDate: string): string {
  return new Date(`${isoDate}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

function Progress({ share }: { share: number }) {
  const percent = Math.round(share * 100);
  return (
    <div className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
      <div className="h-1.5 w-32 overflow-hidden rounded-full bg-muted" aria-hidden>
        <div className="h-full bg-primary transition-[width]" style={{ width: `${percent}%` }} />
      </div>
      {percent < 100 ? `Uploading ${percent}%` : 'Finishing…'}
    </div>
  );
}
