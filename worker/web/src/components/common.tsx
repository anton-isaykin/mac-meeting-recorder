import { Pause, Play, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { shortError, when, whenAbsolute, whereRecorded } from '@/lib/format';
import { cn } from '@/lib/utils';

/** The page heading, an optional line under it, actions on the right; also the browser tab's title. */
export function PageTitle({
  title,
  tabTitle,
  subtitle,
  children,
}: {
  title: React.ReactNode;
  tabTitle?: string;
  subtitle?: React.ReactNode;
  children?: React.ReactNode;
}) {
  const tab = tabTitle ?? (typeof title === 'string' ? title : undefined);
  useEffect(() => {
    document.title = tab ? `${tab} · Meeting Recorder` : 'Meeting Recorder';
  }, [tab]);
  return (
    <div className="mb-5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
      <div>
        <h1 className="text-xl font-semibold tracking-tight">{title}</h1>
        {subtitle && <p className="mt-0.5 text-sm text-muted-foreground">{subtitle}</p>}
      </div>
      {children}
    </div>
  );
}

export function Section({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="mb-9">
      <h2 className="text-sm font-semibold">{title}</h2>
      {description && <p className="mt-0.5 max-w-3xl text-[13px] text-muted-foreground">{description}</p>}
      <div className="mt-2.5">{children}</div>
    </section>
  );
}

export function ErrorNote({ error }: { error: string | null | undefined }) {
  if (!error) return null;
  return (
    <p role="alert" title={error} className="mb-4 rounded-md border border-destructive/40 px-3 py-2 text-sm [overflow-wrap:anywhere] text-destructive">
      {shortError(error)}
    </p>
  );
}

/** The outcome of the last action (one line each, when there are several), until dismissed. */
export function Notice({ text, onClose }: { text: string | null; onClose: () => void }) {
  if (!text) return null;
  return (
    <div role="status" className="mb-4 flex items-start gap-2 rounded-md border bg-muted/50 px-3 py-2 text-sm">
      <span className="flex-1 [overflow-wrap:anywhere] whitespace-pre-line">{text}</span>
      <button type="button" onClick={onClose} className="rounded-sm text-muted-foreground hover:text-foreground" aria-label="Dismiss">
        <X className="size-4" />
      </button>
    </div>
  );
}

export function Muted({ children, className }: { children: React.ReactNode; className?: string }) {
  return <p className={cn('text-sm text-muted-foreground', className)}>{children}</p>;
}

/**
 * When a call started, on the viewer's own clock. Hovering shows the clock of the place the call
 * was recorded in.
 */
export function Time({ iso, fallback = '', absolute = false }: { iso: string | null | undefined; fallback?: string; absolute?: boolean }) {
  if (!iso) return <>{fallback}</>;
  const text = absolute ? whenAbsolute(iso, fallback) : when(iso, fallback);
  const recorded = whereRecorded(iso);
  if (!recorded) return <time dateTime={iso}>{text}</time>;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <time dateTime={iso}>{text}</time>
      </TooltipTrigger>
      <TooltipContent>
        <span className="block opacity-70">Where it was recorded</span>
        {recorded}
      </TooltipContent>
    </Tooltip>
  );
}

// One sample plays at a time across the page.
let current: { audio: HTMLAudioElement; stop: () => void } | null = null;

/**
 * Plays a voice sample (the parts where only this voice speaks); a second click stops it. With
 * `autoPlay` it starts by itself when it appears.
 */
export function PlayButton({ src, label, autoPlay = false }: { src: string; label: string; autoPlay?: boolean }) {
  const [state, setState] = useState<'idle' | 'loading' | 'playing' | 'error'>('idle');

  useEffect(
    () => () => {
      if (current?.audio.dataset.src === src) current.stop();
    },
    [src],
  );

  function toggle() {
    if (state === 'playing' || state === 'loading') {
      current?.stop();
      return;
    }
    current?.stop();
    const audio = new Audio(src);
    audio.dataset.src = src;
    let stopped = false;
    const stop = () => {
      stopped = true;
      audio.pause();
      audio.removeAttribute('src');
      audio.load(); // cancels the download
      setState('idle');
      if (current?.audio === audio) current = null;
    };
    const fail = () => {
      if (stopped) return;
      setState('error');
      if (current?.audio === audio) current = null;
    };
    current = { audio, stop };
    audio.addEventListener('playing', () => setState('playing'));
    audio.addEventListener('ended', stop);
    audio.addEventListener('error', fail);
    setState('loading');
    audio.play().catch(fail);
  }

  useEffect(() => {
    if (autoPlay) toggle();
    // Only when the button appears: a button that is there already plays on a click.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const hint = state === 'error' ? `Could not play ${label}` : state === 'idle' ? `Play ${label}` : `Stop ${label}`;
  return (
    <Button
      type="button"
      variant="outline"
      size="icon-xs"
      onClick={toggle}
      title={hint}
      aria-label={hint}
      aria-pressed={state === 'playing'}
      aria-busy={state === 'loading'}
      className={cn('max-sm:size-8', state === 'error' && 'border-destructive/50 text-destructive', state === 'loading' && 'animate-pulse')}
    >
      {state === 'playing' ? <Pause /> : <Play />}
    </Button>
  );
}
