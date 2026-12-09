import { Upload } from 'lucide-react';
import { Link, useNavigate } from 'react-router';
import { api } from '@/api';
import type { RecordingSummary } from '@/api';
import { ErrorNote, Muted, PageTitle, Time } from '@/components/common';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { duration, money, shortError } from '@/lib/format';
import { useData } from '@/lib/useData';

const inProgress = (r: RecordingSummary) => r.status === 'uploaded' || r.status === 'transcribing';

export function RecordingsPage() {
  // A recording being transcribed changes by itself: check again every 10 s until it is done.
  const { data, error } = useData(api.recordings, [], { pollMs: 10_000, poll: (list) => list.some(inProgress) });
  const navigate = useNavigate();
  const costs = (data ?? []).map((r) => r.transcriptionCostUsd).filter((c) => c !== null);
  const spent = costs.length ? `${money(costs.reduce((a, b) => a + b, 0))} spent on transcription` : null;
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
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead className="w-full">Call</TableHead>
              <TableHead className="hidden sm:table-cell">App</TableHead>
              <TableHead className="hidden text-right sm:table-cell">Length</TableHead>
              <TableHead className="hidden text-right lg:table-cell">Cost</TableHead>
              <TableHead className="hidden md:table-cell">People</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.map((r) => {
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
                  <TableCell className="font-medium">
                    <Link to={href} onClick={(e) => e.stopPropagation()} className="rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">
                      <Time iso={r.startedAt ?? r.createdAt} fallback={r.id} />
                    </Link>
                  </TableCell>
                  <TableCell className="max-w-0 min-w-40 truncate" title={r.title ?? undefined}>
                    {r.title ?? <span className="text-muted-foreground">Untitled</span>}
                  </TableCell>
                  <TableCell className="hidden sm:table-cell">{r.app}</TableCell>
                  <TableCell className="hidden text-right tabular-nums sm:table-cell">{duration(r.durationSeconds)}</TableCell>
                  <TableCell className="hidden text-right tabular-nums text-muted-foreground lg:table-cell" title="What transcribing it cost">
                    {money(r.transcriptionCostUsd)}
                  </TableCell>
                  <TableCell className="hidden max-w-56 truncate text-muted-foreground md:table-cell" title={r.error ?? r.people ?? undefined}>
                    {r.status === 'failed' && r.error ? shortError(r.error) : r.people}
                  </TableCell>
                  <TableCell>
                    <Status recording={r} />
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      )}
    </>
  );
}

function Status({ recording: r }: { recording: RecordingSummary }) {
  if (r.status === 'failed') {
    return (
      <Badge variant="outline" className="border-destructive/40 text-destructive" title={r.error ?? undefined}>
        Failed
      </Badge>
    );
  }
  if (inProgress(r)) {
    return (
      <span className="flex items-center gap-1.5 text-muted-foreground">
        <span className="size-1.5 animate-pulse rounded-full bg-current" aria-hidden />
        {r.status === 'uploaded' ? 'Queued' : 'Transcribing'}
      </span>
    );
  }
  if (r.unknownVoices > 0) {
    return (
      <Badge variant="outline" className="border-amber-500/50 text-amber-700 dark:text-amber-400">
        {r.unknownVoices} <span className="hidden sm:inline">{r.unknownVoices === 1 ? 'voice' : 'voices'}</span> to name
      </Badge>
    );
  }
  return null;
}
