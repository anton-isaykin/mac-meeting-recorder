import { useId, useState } from 'react';
import type { Person, PersonRef } from '@/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';

/**
 * One field for "who is it": suggests the people known so far; a name that is not among them
 * makes a new person (the field says so). Fits in a table row.
 */
export function PersonPicker({
  people,
  initialName = '',
  action,
  label,
  onSubmit,
}: {
  people: Person[];
  initialName?: string;
  action: string;
  /** What the field is for, for screen readers: "Who is Voice 1 (Today 15:00)". */
  label: string;
  onSubmit: (ref: PersonRef) => Promise<void>;
}) {
  const listId = useId();
  const errorId = useId();
  const [name, setName] = useState(initialName);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const typed = name.trim();
  const matches = typed ? people.filter((p) => p.displayName.toLocaleLowerCase() === typed.toLocaleLowerCase()) : [];
  const isNew = typed !== '' && matches.length === 0;
  const unchanged = typed === initialName.trim();

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!typed || unchanged) return;
    if (matches.length > 1) {
      setMessage(`Several people are called ${typed}: rename one of them on the People page first.`);
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await onSubmit(matches.length === 1 ? { personId: matches[0].id } : { name: typed });
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="min-w-0 max-sm:flex-1">
      <div className="flex items-center gap-1.5 max-sm:flex-wrap">
      <Input
        className="h-9 min-w-0 flex-1 px-2 text-base sm:h-7 sm:w-44 sm:flex-none sm:text-sm"
        placeholder="Name or pick…"
        aria-label={label}
        aria-describedby={message ? errorId : undefined}
        aria-invalid={message ? true : undefined}
        list={listId}
        value={name}
        onChange={(e) => {
          setName(e.target.value);
          setMessage(null);
        }}
      />
      <datalist id={listId}>
        {people.map((p) => (
          <option key={p.id} value={p.displayName} />
        ))}
      </datalist>
      <Button type="submit" size="sm" variant="outline" className="h-9 px-2.5 sm:h-7" disabled={busy || !typed || unchanged}>
        {busy ? 'Saving…' : action}
      </Button>
      {isNew && !unchanged && !message && <span className="text-xs text-muted-foreground max-sm:order-last max-sm:basis-full">new person</span>}
      </div>
      {message && (
        <p id={errorId} className="mt-0.5 text-xs whitespace-normal text-destructive">
          {message}
        </p>
      )}
    </form>
  );
}
