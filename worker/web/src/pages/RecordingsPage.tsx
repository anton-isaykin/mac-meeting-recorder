import { useNavigate } from 'react-router';
import { api } from '@/api';
import { ErrorNote, PageTitle } from '@/components/Layout';
import { Badge } from '@/components/ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { duration, when } from '@/lib/format';
import { useData } from '@/lib/useData';

export function RecordingsPage() {
  const { data, error } = useData(api.recordings);
  const navigate = useNavigate();
  return (
    <>
      <PageTitle title="Recordings" />
      <ErrorNote error={error} />
      {!data && !error && <p className="text-sm text-muted-foreground">Loading…</p>}
      {data && data.length === 0 && <p className="text-muted-foreground">Nothing recorded yet.</p>}
      {data && data.length > 0 && (
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>When</TableHead>
              <TableHead>App</TableHead>
              <TableHead>Length</TableHead>
              <TableHead>People</TableHead>
              <TableHead className="text-right">Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {data.map((r) => (
              <TableRow key={r.id} className="cursor-pointer" onClick={() => navigate(`/recordings/${encodeURIComponent(r.id)}`)}>
                <TableCell className="font-medium">{when(r.startedAt ?? r.createdAt, r.id)}</TableCell>
                <TableCell>{r.app}</TableCell>
                <TableCell className="tabular-nums">{duration(r.durationSeconds)}</TableCell>
                <TableCell className="max-w-64 truncate text-muted-foreground">{r.people}</TableCell>
                <TableCell className="text-right">
                  {r.unknownVoices > 0 && (
                    <Badge variant="outline" className="mr-2">
                      {r.unknownVoices} to name
                    </Badge>
                  )}
                  <Badge variant={r.status === 'failed' ? 'destructive' : 'secondary'}>{r.status}</Badge>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </>
  );
}
