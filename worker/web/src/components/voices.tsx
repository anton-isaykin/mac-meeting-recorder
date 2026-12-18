// What the recording's page and the Voices page share: hearing a voice's samples, and naming a voice.
import { SkipForward } from 'lucide-react';
import { useCallback, useRef, useState } from 'react';
import { api, sampleUrl } from '@/api';
import type { PersonRef, Speaker } from '@/api';
import { PlayButton } from '@/components/common';
import { Button } from '@/components/ui/button';
import { shortError } from '@/lib/format';

/**
 * Plays a voice's sample, and steps through its other samples: the one heard last is the one that
 * goes to ElevenLabs when the voice is named, so a sample with somebody else in it can be passed
 * over. `onSample` gets the number of the sample chosen.
 */
export function SamplePlayer({
  recordingId,
  label,
  name,
  sample,
  onSample,
}: {
  recordingId: string;
  label: string;
  /** What the voice is called, for the buttons' hints: "Voice 1". */
  name: string;
  sample: number;
  onSample: (sample: number) => void;
}) {
  // How many samples the voice has: asked when another one is wanted for the first time.
  const [count, setCount] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [stepped, setStepped] = useState(false);

  const next = async () => {
    let n = count;
    if (n === null) {
      setBusy(true);
      try {
        n = (await api.voiceSamples(recordingId, label)).samples.length;
      } catch {
        n = 1;
      }
      setBusy(false);
      setCount(n);
    }
    if (n > 1) {
      setStepped(true);
      onSample((sample + 1) % n);
    }
  };
  const only = count !== null && count <= 1;
  const hint = only
    ? `${name} has no other sample`
    : `Hear another sample of ${name}${count === null ? '' : ` (this is ${sample + 1} of ${count})`}. The one you hear last goes to ElevenLabs`;
  return (
    <span className="inline-flex items-center gap-1">
      {/* A new button for every sample: the one stepped to starts playing at once. */}
      <PlayButton key={sample} src={sampleUrl(recordingId, label, sample)} label={name} autoPlay={stepped} />
      <Button type="button" variant="ghost" size="icon-xs" className="text-muted-foreground max-sm:size-8" disabled={busy || only} title={hint} aria-label={hint} onClick={next}>
        <SkipForward />
      </Button>
      {count !== null && count > 1 && (
        <span className="text-xs text-muted-foreground tabular-nums" aria-hidden>
          {sample + 1}/{count}
        </span>
      )}
    </span>
  );
}

/** The voices being added to ElevenLabs right now: "<recording id>/<label>" → the person's name. */
export type Adding = Record<string, string>;

export const voiceKey = (recordingId: string, label: string) => `${recordingId}/${label}`;

/** Adds a line to a page's note: two voices added at once can both go wrong. */
export const addLine = (text: string) => (note: string | null) => (note ? `${note}\n${text}` : text);


/**
 * Naming a voice, in two steps: the name is saved at once (`name` resolves then, and `onChange`
 * gets the recording's voices as they are now), and a voice that has no profile in ElevenLabs is
 * added there after that, in the background, which takes seconds. `adding` lists the voices on
 * their way there. `onProblem` gets what went wrong with that, if anything: ElevenLabs taking the
 * voice for somebody else's, or failing.
 */
export function useNaming(onChange: (recordingId: string, speakers: Speaker[]) => void, onProblem: (text: string) => void) {
  const [adding, setAdding] = useState<Adding>({});
  // The page's latest handlers: an addition that ends later calls those, not the ones it started with.
  const handlers = useRef({ onChange, onProblem });
  handlers.current = { onChange, onProblem };

  const register = useCallback(async (recordingId: string, label: string, sample: number, who: string) => {
    const key = voiceKey(recordingId, label);
    setAdding((all) => ({ ...all, [key]: who }));
    try {
      const done = await api.registerVoice(recordingId, label, sample);
      handlers.current.onChange(recordingId, done.speakers);
      if (done.outcome === 'conflict' || done.outcome === 'short') handlers.current.onProblem(done.status);
    } catch (error) {
      const why = shortError(error instanceof Error ? error.message : String(error));
      handlers.current.onProblem(`${who} is named, but not added to ElevenLabs: ${why}. Try "Add to ElevenLabs" again.`);
    } finally {
      setAdding(({ [key]: _, ...rest }) => rest);
    }
  }, []);

  const name = useCallback(
    async (recordingId: string, label: string, ref: PersonRef, sample: number) => {
      const named = await api.nameVoice(recordingId, label, ref);
      handlers.current.onChange(recordingId, named.speakers);
      const who = named.speakers.find((s) => s.label === label)?.name ?? label;
      if (named.register) void register(recordingId, label, sample, who);
    },
    [register],
  );

  return { adding, name, register };
}

/** For a voice with a name here but no profile in the speaker library. */
export function AddToElevenLabs({ tooShort, adding, onAdd }: { tooShort: boolean; adding: boolean; onAdd: () => void }) {
  if (tooShort) {
    return (
      <span className="text-muted-foreground" title="ElevenLabs needs a few seconds of this voice speaking alone">
        Too short for ElevenLabs
      </span>
    );
  }
  if (adding) return <AddingNote />;
  return (
    <Button
      size="sm"
      variant="outline"
      className="h-9 px-2.5 sm:h-7"
      title="Add this voice to the ElevenLabs speaker library, so future calls recognize it"
      onClick={onAdd}
    >
      Add to ElevenLabs
    </Button>
  );
}

export function AddingNote({ who }: { who?: string }) {
  return (
    <span role="status" className="inline-flex items-center gap-2 text-muted-foreground">
      <span className="size-1.5 animate-pulse rounded-full bg-current" aria-hidden />
      Adding {who ? `${who} ` : ''}to ElevenLabs…
    </span>
  );
}
