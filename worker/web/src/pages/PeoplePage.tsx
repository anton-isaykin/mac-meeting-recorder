import { Pencil, Trash2 } from 'lucide-react';
import { useRef, useState } from 'react';
import { Link } from 'react-router';
import { api } from '@/api';
import type { Person } from '@/api';
import { ErrorNote, Muted, Notice, PageTitle, Time } from '@/components/common';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useData } from '@/lib/useData';

export function PeoplePage() {
  const { data, error, reload } = useData(api.people);
  const [note, setNote] = useState<string | null>(null);
  return (
    <>
      <PageTitle title="People" />
      <ErrorNote error={error} />
      <Notice text={note} onClose={() => setNote(null)} />
      {!data && !error && <Muted>Loading…</Muted>}
      {data && data.length === 0 && <Muted>Nobody yet. People appear once their voices are named.</Muted>}
      {data && data.length > 0 && (
        <Table className="min-w-[40rem]">
          <TableHeader>
            <TableRow>
              <TableHead className="w-full">Name</TableHead>
              <TableHead className="text-right">Recordings</TableHead>
              <TableHead>Last heard</TableHead>
              <TableHead title="Profiles of this person's voice in the ElevenLabs speaker library">ElevenLabs profiles</TableHead>
              <TableHead>Merge</TableHead>
              <TableHead className="w-0">
                <span className="sr-only">Delete</span>
              </TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.map((p) => (
              <PersonRow
                key={p.id}
                person={p}
                people={data}
                onDone={(message) => {
                  setNote(message);
                  reload();
                }}
              />
            ))}
          </TableBody>
        </Table>
      )}
    </>
  );
}

function PersonRow({ person: p, people, onDone }: { person: Person; people: Person[]; onDone: (message: string) => void }) {
  const [editing, setEditing] = useState(false);
  const [name, setName] = useState(p.name ?? '');
  const [error, setError] = useState<string | null>(null);
  const pencil = useRef<HTMLButtonElement>(null);

  function stopEditing() {
    setEditing(false);
    setError(null);
    setTimeout(() => pencil.current?.focus());
  }

  async function run(action: () => Promise<unknown>, message: string) {
    setError(null);
    try {
      await action();
      setEditing(false);
      onDone(message);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <TableRow className="group">
      <TableCell className="font-medium">
        {editing ? (
          <form
            className="flex items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault();
              const typed = name.trim();
              if (typed && typed !== p.name) void run(() => api.renamePerson(p.id, typed), `${p.displayName} is now ${typed}.`);
              else stopEditing();
            }}
          >
            <Input
              autoFocus
              className="h-7 w-48 px-2 text-base sm:text-sm"
              value={name}
              aria-label={`New name for ${p.displayName}`}
              onChange={(e) => setName(e.target.value)}
              onKeyDown={(e) => e.key === 'Escape' && stopEditing()}
            />
            <Button type="submit" size="sm" variant="outline" className="h-7 px-2.5">
              Save
            </Button>
            <Button type="button" size="sm" variant="ghost" className="h-7 px-2" onClick={stopEditing}>
              Cancel
            </Button>
          </form>
        ) : (
          <span className="flex items-center gap-1.5">
            {p.displayName}
            {p.isMe && p.name && <Badge variant="outline">you</Badge>}
            <Button
              ref={pencil}
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:hover)]:opacity-0"
              aria-label={`Rename ${p.displayName}`}
              title="Rename"
              onClick={() => {
                setName(p.name ?? '');
                setEditing(true);
              }}
            >
              <Pencil />
            </Button>
          </span>
        )}
        {error && <div className="text-xs font-normal whitespace-normal text-destructive">{error}</div>}
      </TableCell>
      <TableCell className="text-right tabular-nums">{p.recordings}</TableCell>
      <TableCell className="text-muted-foreground">
        <Time iso={p.lastHeard} />
      </TableCell>
      <TableCell className="font-mono text-xs text-muted-foreground">
        {p.voices.length > 0 ? (
          p.voices.map((v) => v.id).join(', ')
        ) : (
          <Link to="/voices" className="font-sans text-sm hover:text-foreground hover:underline">
            None yet
          </Link>
        )}
      </TableCell>
      <TableCell>
        {!p.isMe && (
          <Select
            value=""
            onValueChange={(into) => {
              const target = people.find((other) => other.id === into);
              if (!target) return;
              const question =
                `Merge ${p.displayName} into ${target.displayName}?\n\n` +
                `${p.displayName}'s recordings, voices and ElevenLabs profiles move to ${target.displayName}, ` +
                `and ${p.displayName} is removed. This cannot be undone.`;
              if (confirm(question)) void run(() => api.mergePerson(p.id, target.id), `${p.displayName} merged into ${target.displayName}.`);
            }}
          >
            <SelectTrigger
              size="sm"
              className="w-36 border-transparent text-sm shadow-none hover:border-input data-[size=sm]:h-7 dark:bg-transparent"
              aria-label={`Merge ${p.displayName} into another person`}
            >
              <SelectValue placeholder="Merge into…" />
            </SelectTrigger>
            <SelectContent>
              {people
                .filter((other) => other.id !== p.id)
                .map((other) => (
                  <SelectItem key={other.id} value={other.id}>
                    {other.displayName}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
        )}
      </TableCell>
      <TableCell className="pl-0">
        {!p.isMe && (
          <Button
            variant="ghost"
            size="icon-xs"
            className="text-muted-foreground hover:text-destructive"
            title={`Delete ${p.displayName}`}
            aria-label={`Delete ${p.displayName}`}
            onClick={() => {
              const profiles = p.voices.length;
              const question =
                `Delete ${p.displayName}?\n\n` +
                (profiles > 0
                  ? `${profiles === 1 ? 'Their ElevenLabs profile is' : `Their ${profiles} ElevenLabs profiles are`} deleted too, so future calls will not recognize this voice. `
                  : '') +
                (p.recordings > 0
                  ? `In ${p.recordings === 1 ? '1 recording' : `${p.recordings} recordings`} the voice becomes unnamed again; you can name it again there. `
                  : '') +
                'The recordings themselves stay. This cannot be undone.';
              if (!confirm(question)) return;
              void run(() => api.deletePerson(p.id), `Deleted ${p.displayName}.`);
            }}
          >
            <Trash2 />
          </Button>
        )}
      </TableCell>
    </TableRow>
  );
}
