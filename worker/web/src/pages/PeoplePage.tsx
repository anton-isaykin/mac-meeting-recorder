import { useState } from 'react';
import { api } from '@/api';
import type { Person } from '@/api';
import { ErrorNote, PageTitle } from '@/components/Layout';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { when } from '@/lib/format';
import { useData } from '@/lib/useData';
import { DeleteProfileButton } from './VoicesPage';

export function PeoplePage() {
  const { data, error, reload } = useData(api.people);
  return (
    <>
      <PageTitle title="People" />
      <ErrorNote error={error} />
      {!data && !error && <p className="text-sm text-muted-foreground">Loading…</p>}
      {data && data.length === 0 && <p className="text-muted-foreground">Nobody yet.</p>}
      <div className="grid gap-3 md:grid-cols-2">
        {data?.map((p) => <PersonCard key={p.id} person={p} people={data} onChange={reload} />)}
      </div>
    </>
  );
}

function PersonCard({ person: p, people, onChange }: { person: Person; people: Person[]; onChange: () => void }) {
  const [name, setName] = useState(p.name ?? '');
  const [into, setInto] = useState('');
  const [error, setError] = useState<string | null>(null);

  async function run(action: () => Promise<unknown>) {
    setError(null);
    try {
      await action();
      onChange();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4">
        <CardTitle className="flex items-center gap-2 text-base">
          {p.displayName}
          {p.isMe && <Badge variant="secondary">you</Badge>}
        </CardTitle>
        <CardDescription>
          #{p.id} · {p.recordings} recording{p.recordings === 1 ? '' : 's'}
          {p.lastHeard ? ` · last ${when(p.lastHeard)}` : ''}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-4">
        <div>
          <div className="mb-1 text-xs font-medium text-muted-foreground">ElevenLabs profiles</div>
          {p.voices.length === 0 ? (
            <p className="text-sm text-muted-foreground">None yet: name one of their voices on the Voices page.</p>
          ) : (
            <div className="flex flex-wrap items-center gap-1">
              {p.voices.map((v) => (
                <span key={v.id} className="inline-flex items-center rounded-md border pl-2 font-mono text-xs">
                  {v.id}
                  <DeleteProfileButton id={v.id} onDeleted={onChange} />
                </span>
              ))}
            </div>
          )}
        </div>
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => api.renamePerson(p.id, name));
          }}
        >
          <Input value={name} placeholder="Name" onChange={(e) => setName(e.target.value)} />
          <Button type="submit" variant="secondary" disabled={!name.trim() || name === p.name}>
            Rename
          </Button>
        </form>
        {!p.isMe && (
          <div className="flex gap-2">
            <Select value={into} onValueChange={setInto}>
              <SelectTrigger className="flex-1">
                <SelectValue placeholder="Same person as…" />
              </SelectTrigger>
              <SelectContent>
                {people
                  .filter((other) => other.id !== p.id)
                  .map((other) => (
                    <SelectItem key={other.id} value={String(other.id)}>
                      {other.displayName}
                    </SelectItem>
                  ))}
              </SelectContent>
            </Select>
            <Button
              variant="secondary"
              disabled={!into}
              onClick={() => {
                const target = people.find((other) => String(other.id) === into);
                if (target && confirm(`Merge ${p.displayName} into ${target.displayName}?`)) void run(() => api.mergePerson(p.id, target.id));
              }}
            >
              Merge
            </Button>
          </div>
        )}
        {error && <p className="text-sm text-destructive">{error}</p>}
      </CardContent>
    </Card>
  );
}
