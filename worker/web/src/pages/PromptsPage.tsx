import { useEffect, useState } from 'react';
import { api } from '@/api';
import type { Prompt } from '@/api';
import { ErrorNote, Muted, PageTitle, Section, Time } from '@/components/common';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { shortError } from '@/lib/format';
import { useData } from '@/lib/useData';

/** Every prompt the worker gives to a language model, one under another. */
export function PromptsPage() {
  const prompts = useData(api.prompts);
  return (
    <>
      <PageTitle title="Prompts" subtitle="What the language model is told. A change counts from the next message it writes." />
      <ErrorNote error={prompts.error} />
      {!prompts.data && !prompts.error && <Muted>Loading…</Muted>}
      {prompts.data?.map((prompt) => (
        <PromptEditor key={prompt.id} prompt={prompt} onSaved={(saved) => prompts.set((all) => all.map((p) => (p.id === saved.id ? saved : p)))} />
      ))}
    </>
  );
}

function PromptEditor({ prompt, onSaved }: { prompt: Prompt; onSaved: (prompt: Prompt) => void }) {
  const [text, setText] = useState(prompt.text);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const changed = text.trim() !== prompt.text;

  // Closing or reloading the tab with unsaved text asks first.
  useEffect(() => {
    if (!changed) return;
    const ask = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', ask);
    return () => window.removeEventListener('beforeunload', ask);
  }, [changed]);

  const run = async (request: () => Promise<Prompt>) => {
    setBusy(true);
    setError(null);
    try {
      const saved = await request();
      setText(saved.text);
      onSaved(saved);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const save = () => run(() => api.savePrompt(prompt.id, text));

  return (
    <Section title={prompt.name} description={prompt.description}>
      <Textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 's' || !(e.metaKey || e.ctrlKey)) return;
          e.preventDefault();
          if (changed && text.trim() && !busy) void save();
        }}
        aria-label={prompt.name}
        className="max-h-[65vh] min-h-64 leading-6"
        disabled={busy}
      />
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={save} disabled={busy || !changed || !text.trim()}>
          Save
        </Button>
        {changed && (
          <Button size="sm" variant="ghost" onClick={() => setText(prompt.text)} disabled={busy}>
            Discard changes
          </Button>
        )}
        {prompt.updatedAt !== null && !changed && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              if (confirm('Go back to the default prompt? Your text is lost.')) void run(() => api.resetPrompt(prompt.id));
            }}
            disabled={busy}
          >
            Reset to default
          </Button>
        )}
        <span className="ml-auto text-sm text-muted-foreground">
          {changed ? (
            'Not saved yet'
          ) : prompt.updatedAt === null ? (
            'The default'
          ) : (
            <>
              Changed <Time iso={prompt.updatedAt} />
            </>
          )}
        </span>
        {error && (
          <p role="alert" className="w-full text-sm text-destructive">
            {shortError(error)}
          </p>
        )}
      </div>
    </Section>
  );
}
