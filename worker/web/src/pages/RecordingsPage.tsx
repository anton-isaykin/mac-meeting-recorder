import { Upload, X } from 'lucide-react';
import { useId, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api } from '@/api';
import type { Person, RecordingSummary } from '@/api';
import { ErrorNote, Muted, PageTitle, Time } from '@/components/common';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { duration, localDay, money, plural, shortError } from '@/lib/format';
import { useData } from '@/lib/useData';
import { cn } from '@/lib/utils';

/** On a phone the cells of a row run in one line: a dot before each one after the first. */
const DOT = "max-sm:before:mr-2 max-sm:before:content-['·']";

const inProgress = (r: RecordingSummary) => r.status === 'uploaded' || r.status === 'transcribing';
/** Not transcribed (yet): a row that has a status to show instead of its cost and people. */
const busy = (r: RecordingSummary) => inProgress(r) || r.status === 'failed';

export function RecordingsPage() {
  // A recording being transcribed changes by itself: check again every 10 s until it is done.
  const { data, error } = useData(api.recordings, [], { pollMs: 10_000, poll: (list) => list.some(inProgress) });
  const people = useData(api.people);
  const navigate = useNavigate();
  const [filter, setFilter] = useFilter();
  const costs = (data ?? []).map((r) => r.transcriptionCostUsd).filter((c) => c !== null);
  const spent = costs.length ? `${money(costs.reduce((a, b) => a + b, 0))} spent on transcription` : null;
  const shown = data ? data.filter((r) => matches(r, filter)) : null;
  return (
    <>
      <PageTitle title="Recordings" subtitle={spent}>
        <Button asChild variant="outline" size="sm">
          <Link to="/upload">
            <Upload />
            Upload a recording
          </Link>
        </Button>
      </PageTitle>
      <ErrorNote error={error} />
      {!data && !error && <Muted>Loading…</Muted>}
      {data && data.length === 0 && <Muted>Nothing recorded yet. Calls appear here once the app uploads them.</Muted>}
      {data && data.length > 0 && (
        <Filters filter={filter} onChange={setFilter} people={people.data ?? []} shown={shown?.length ?? 0} total={data.length} />
      )}
      {shown && data && data.length > 0 && shown.length === 0 && <Muted>No calls match these filters.</Muted>}
      {shown && shown.length > 0 && (
        // On a phone each call is a block: its name, then when, the app and the length in one line.
        <Table stack>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead className="w-full">Call</TableHead>
              <TableHead className="hidden sm:table-cell">App</TableHead>
              <TableHead className="hidden text-right sm:table-cell">Length</TableHead>
              <TableHead className="hidden text-right lg:table-cell">Cost</TableHead>
              <TableHead className="hidden md:table-cell">People</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((r) => {
              const href = `/recordings/${r.id}`;
              return (
                <TableRow
                  key={r.id}
                  className="cursor-pointer focus-within:bg-muted/30"
                  onClick={(e) => {
                    if (window.getSelection()?.toString()) return; // selecting text, not opening
                    if (e.metaKey || e.ctrlKey) window.open(href, '_blank');
                    else navigate(href);
                  }}
                >
                  <TableCell className="font-medium max-sm:font-normal max-sm:text-muted-foreground">
                    <Link to={href} onClick={(e) => e.stopPropagation()} className="rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">
                      <Time iso={r.startedAt} fallback={r.id} />
                    </Link>
                  </TableCell>
                  <TableCell
                    className="max-w-0 min-w-40 truncate max-sm:order-first max-sm:max-w-none max-sm:basis-full max-sm:font-medium max-sm:whitespace-normal"
                    title={r.title ?? undefined}
                  >
                    {r.title ?? <span className="text-muted-foreground">Untitled</span>}
                    {/* Narrow screens have no Cost and People columns: what is going on, or who spoke, goes under the name. */}
                    {(busy(r) || r.unknownVoices > 0 || r.people) && (
                      <div className="mt-1 flex items-center gap-2 font-normal md:hidden">
                        {busy(r) ? (
                          <Status recording={r} />
                        ) : (
                          <>
                            {r.people && <span className="min-w-0 truncate text-muted-foreground">{r.people}</span>}
                            {r.unknownVoices > 0 && <VoicesToName count={r.unknownVoices} />}
                          </>
                        )}
                      </div>
                    )}
                  </TableCell>
                  <TableCell className={cn('text-muted-foreground sm:text-foreground', r.app ? DOT : 'max-sm:hidden')}>{r.app}</TableCell>
                  <TableCell className={cn('text-right tabular-nums max-sm:text-muted-foreground', r.durationSeconds !== null ? DOT : 'max-sm:hidden')}>
                    {duration(r.durationSeconds)}
                  </TableCell>
                  {busy(r) ? (
                    // No cost and no people yet: their place says what is going on.
                    <>
                      <TableCell colSpan={2} className="hidden max-w-56 lg:table-cell">
                        <Status recording={r} />
                      </TableCell>
                      <TableCell className="hidden max-w-56 md:table-cell lg:hidden">
                        <Status recording={r} />
                      </TableCell>
                    </>
                  ) : (
                    <>
                      <TableCell className="hidden text-right tabular-nums text-muted-foreground lg:table-cell" title="What transcribing it cost">
                        {money(r.transcriptionCostUsd)}
                      </TableCell>
                      <TableCell className="hidden max-w-56 text-muted-foreground md:table-cell" title={r.people ?? undefined}>
                        <div className="flex items-center gap-2">
                          <span className="truncate">{r.people}</span>
                          {r.unknownVoices > 0 && <VoicesToName count={r.unknownVoices} />}
                        </div>
                      </TableCell>
                    </>
                  )}
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </>
  );
}

/** Calls from `from` to `to` (days on the viewer's clock, both included) where all of `people` were heard. */
interface Filter {
  from: string;
  to: string;
  people: string[];
}

const isFiltered = (f: Filter) => f.from !== '' || f.to !== '' || f.people.length > 0;

function matches(r: RecordingSummary, f: Filter): boolean {
  const day = localDay(r.startedAt);
  if (f.from && (!day || day < f.from)) return false;
  if (f.to && (!day || day > f.to)) return false;
  return f.people.every((id) => r.personIds.includes(id));
}

/** The filter lives in the address (?from=2026-12-01&to=2026-12-14&people=per_…,per_…): back and reload keep it. */
function useFilter(): [Filter, (f: Filter) => void] {
  const [params, setParams] = useSearchParams();
  const filter: Filter = {
    from: params.get('from') ?? '',
    to: params.get('to') ?? '',
    people: (params.get('people') ?? '').split(',').filter(Boolean),
  };
  const set = (f: Filter) => {
    const next = new URLSearchParams();
    if (f.from) next.set('from', f.from);
    if (f.to) next.set('to', f.to);
    if (f.people.length) next.set('people', f.people.join(','));
    setParams(next, { replace: true });
  };
  return [filter, set];
}

function Filters({
  filter,
  onChange,
  people,
  shown,
  total,
}: {
  filter: Filter;
  onChange: (f: Filter) => void;
  people: Person[];
  shown: number;
  total: number;
}) {
  return (
    <div className="mb-4 flex flex-wrap items-center gap-x-4 gap-y-2 text-sm">
      <div className="flex items-center gap-1.5 max-sm:w-full">
        <label className="text-muted-foreground" htmlFor="filter-from">
          From
        </label>
        <Input
          id="filter-from"
          type="date"
          className="h-8 w-auto px-2 max-sm:min-w-0 max-sm:flex-1"
          value={filter.from}
          max={filter.to || undefined}
          onChange={(e) => onChange({ ...filter, from: e.target.value })}
        />
        <label className="text-muted-foreground" htmlFor="filter-to">
          to
        </label>
        <Input
          id="filter-to"
          type="date"
          className="h-8 w-auto px-2 max-sm:min-w-0 max-sm:flex-1"
          value={filter.to}
          min={filter.from || undefined}
          onChange={(e) => onChange({ ...filter, to: e.target.value })}
        />
      </div>
      <PeopleFilter people={people} selected={filter.people} onChange={(ids) => onChange({ ...filter, people: ids })} />
      {isFiltered(filter) && (
        <span className="flex items-center gap-2 text-muted-foreground">
          {shown} of {plural(total, 'call')}
          <Button variant="ghost" size="sm" className="h-7 px-2" onClick={() => onChange({ from: '', to: '', people: [] })}>
            Clear
          </Button>
        </span>
      )}
    </div>
  );
}

/** People who must all have been heard in the call: chips, and a field to add one more. */
function PeopleFilter({ people, selected, onChange }: { people: Person[]; selected: string[]; onChange: (ids: string[]) => void }) {
  const listId = useId();
  const [typed, setTyped] = useState('');
  const heard = people.filter((p) => p.recordings > 0 && p.displayName);
  const offered = heard.filter((p) => !selected.includes(p.id));
  const nameOf = (id: string) => people.find((p) => p.id === id)?.displayName ?? 'Unknown person';

  const add = (person: Person) => {
    onChange([...selected, person.id]);
    setTyped('');
  };
  const exact = (text: string) => offered.find((p) => p.displayName.toLocaleLowerCase() === text.trim().toLocaleLowerCase());

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      <span className="text-muted-foreground">With</span>
      {selected.map((id) => (
        <Badge key={id} variant="secondary" className="h-7 gap-1 pr-1 text-sm font-normal">
          {nameOf(id)}
          <button
            type="button"
            className="rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
            aria-label={`Remove ${nameOf(id)}`}
            onClick={() => onChange(selected.filter((x) => x !== id))}
          >
            <X className="size-3.5" />
          </button>
        </Badge>
      ))}
      <Input
        className="h-8 w-40 px-2"
        placeholder={selected.length ? 'and…' : 'Anyone'}
        aria-label="Show calls with this person"
        list={listId}
        value={typed}
        onChange={(e) => {
          // Picking a name from the list fills in the whole name: take it at once, unless it is
          // also the start of another name ("Anna" and "Anna K"), which Enter then takes.
          const person = exact(e.target.value);
          const longer = person && offered.some((p) => p !== person && p.displayName.toLocaleLowerCase().startsWith(person.displayName.toLocaleLowerCase()));
          if (person && !longer) add(person);
          else setTyped(e.target.value);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            const text = typed.trim().toLocaleLowerCase();
            const starts = offered.filter((p) => p.displayName.toLocaleLowerCase().startsWith(text));
            const person = exact(typed) ?? (starts.length === 1 ? starts[0] : undefined);
            if (text && person) add(person);
          } else if (e.key === 'Backspace' && typed === '' && selected.length > 0) {
            onChange(selected.slice(0, -1));
          }
        }}
      />
      <datalist id={listId}>
        {offered.map((p) => (
          <option key={p.id} value={p.displayName} />
        ))}
      </datalist>
    </div>
  );
}

/** Why a recording has no transcript: queued, being transcribed, or failed and why. */
function Status({ recording: r }: { recording: RecordingSummary }) {
  if (r.status === 'failed') {
    return (
      <span className="flex min-w-0 items-center gap-2" title={r.error ?? undefined}>
        <Badge variant="outline" className="shrink-0 border-destructive/40 text-destructive">
          Failed
        </Badge>
        {r.error && <span className="truncate text-muted-foreground">{shortError(r.error)}</span>}
      </span>
    );
  }
  return (
    <span className="flex items-center gap-1.5 text-muted-foreground">
      <span className="size-1.5 animate-pulse rounded-full bg-current" aria-hidden />
      {r.status === 'uploaded' ? 'Queued' : 'Transcribing'}
    </span>
  );
}

function VoicesToName({ count }: { count: number }) {
  return (
    <Badge variant="outline" className="shrink-0 border-amber-500/50 text-amber-700 dark:text-amber-400">
      {count} {count === 1 ? 'voice' : 'voices'} to name
    </Badge>
  );
}
