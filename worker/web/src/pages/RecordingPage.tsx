import { Link, useParams } from 'react-router';
import { api } from '@/api';
import { ErrorNote, PageTitle } from '@/components/Layout';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { MATCH_LABELS, duration, when } from '@/lib/format';
import { useData } from '@/lib/useData';

export function RecordingPage() {
  const { id = '' } = useParams();
  const { data, error } = useData(() => api.recording(id), [id]);
  const unknown = data?.speakers.filter((s) => s.match === 'unknown').length ?? 0;
  return (
    <>
      <p className="mb-2 text-sm">
        <Link to="/" className="text-muted-foreground hover:text-foreground">
          ← Recordings
        </Link>
      </p>
      <ErrorNote error={error} />
      {data && (
        <>
          <PageTitle title={when(data.startedAt, data.id)}>
            {unknown > 0 && (
              <Button asChild>
                <Link to="/voices">Name {unknown === 1 ? 'the unknown voice' : `${unknown} unknown voices`}</Link>
              </Button>
            )}
          </PageTitle>
          <p className="-mt-4 mb-6 text-sm text-muted-foreground">
            {[data.app, duration(data.durationSeconds), data.language, data.status].filter(Boolean).join(' · ')}
          </p>
          <ErrorNote error={data.error} />
          <div className="mb-6 flex flex-wrap gap-2">
            {data.speakers
              .filter((s) => s.match !== 'minor')
              .map((s) => (
                <Badge key={s.label} variant={s.match === 'unknown' ? 'outline' : 'secondary'} title={`${s.label} · ${s.words} words`}>
                  {s.name} · {MATCH_LABELS[s.match] ?? s.match}
                </Badge>
              ))}
          </div>
          <Card>
            <CardHeader>
              <CardTitle>Transcript</CardTitle>
            </CardHeader>
            <CardContent>
              <pre className="font-mono text-sm leading-relaxed whitespace-pre-wrap">{data.transcript ?? 'No transcript yet.'}</pre>
            </CardContent>
          </Card>
        </>
      )}
    </>
  );
}
