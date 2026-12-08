import { useState } from 'react';
import type { Person, PersonRef } from '@/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';

/** Pick an existing person or type a new name, then submit. */
export function PersonPicker({
  people,
  initialPersonId,
  action,
  onSubmit,
}: {
  people: Person[];
  initialPersonId?: number | null;
  action: string;
  onSubmit: (ref: PersonRef) => Promise<void>;
}) {
  const [personId, setPersonId] = useState(initialPersonId ? String(initialPersonId) : '');
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const ref: PersonRef | null = name.trim() ? { name: name.trim() } : personId ? { personId: Number(personId) } : null;
    if (!ref) {
      setMessage('Pick a person or type a name.');
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await onSubmit(ref);
    } catch (error) {
      setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Select value={personId} onValueChange={setPersonId}>
          <SelectTrigger className="w-48">
            <SelectValue placeholder="Who is it?" />
          </SelectTrigger>
          <SelectContent>
            {people.map((p) => (
              <SelectItem key={p.id} value={String(p.id)}>
                {p.displayName}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input className="w-48 flex-1" placeholder="or a new name" value={name} onChange={(e) => setName(e.target.value)} />
        <Button type="submit" disabled={busy}>
          {busy ? 'Saving…' : action}
        </Button>
      </div>
      {message && <p className="text-sm text-destructive">{message}</p>}
    </form>
  );
}
