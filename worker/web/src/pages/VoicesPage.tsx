import { useState } from 'react';
import { Link } from 'react-router';
import { api, sampleUrl } from '@/api';
import type { Fragment, Person, Profile } from '@/api';
import { ErrorNote, PageTitle } from '@/components/Layout';
import { PersonPicker } from '@/components/PersonPicker';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { when } from '@/lib/format';
import { useData } from '@/lib/useData';

export function VoicesPage() {
  const voices = useData(api.voices);
  const people = useData(api.people);
  const [note, setNote] = useState<string | null>(null);
  const reload = () => {
    voices.reload();
    people.reload();
  };
  const fragments = voices.data?.fragments ?? [];
  const unknown = fragments.filter((f) => f.personId === null);
  const unregistered = fragments.filter((f) => f.personId !== null);
  const profiles = voices.data?.profiles ?? [];

  return (
    <>
      <PageTitle title="Voices" />
      <ErrorNote error={voices.error ?? people.error ?? voices.data?.libraryError ?? null} />
      {note && <p className="mb-4 rounded-md border px-3 py-2 text-sm">{note}</p>}
      {!voices.data && !voices.error && <p className="text-sm text-muted-foreground">Loading…</p>}
      {voices.data && (
        <>

      <Section
        title="Who is this?"
        description="Voices ElevenLabs did not recognize. Naming one registers it in the ElevenLabs speaker library, so the next call recognizes it."
      >
        {unknown.length === 0 && <Empty>No unknown voices.</Empty>}
        {unknown.map((f) => (
          <FragmentCard
            key={`${f.recordingId}/${f.label}`}
            fragment={f}
            people={people.data ?? []}
            action="Save"
            onDone={(status) => {
              setNote(status);
              reload();
            }}
          />
        ))}
      </Section>

      {unregistered.length > 0 && (
        <Section
          title="Not in ElevenLabs yet"
          description={`Voices known here but not in the speaker library (yours, or ones with less than ${voices.data?.minSpeechSeconds ?? 4} s of solo speech).`}
        >
          {unregistered.map((f) => (
            <FragmentCard
              key={`${f.recordingId}/${f.label}`}
              fragment={f}
              people={people.data ?? []}
              action="Register in ElevenLabs"
              onDone={(status) => {
                setNote(status);
                reload();
              }}
            />
          ))}
        </Section>
      )}

      <Section
        title="ElevenLabs profiles"
        description="Every profile in the speaker library and whose voice it is. One person can have several profiles."
      >
        {profiles.length === 0 ? (
          <Empty>The speaker library is empty.</Empty>
        ) : (
          <ProfilesTable
            profiles={profiles}
            people={people.data ?? []}
            onChange={(message) => {
              setNote(message);
              reload();
            }}
          />
        )}
      </Section>
        </>
      )}
    </>
  );
}

function Section({ title, description, children }: { title: string; description: string; children: React.ReactNode }) {
  return (
    <section className="mb-10">
      <h2 className="text-lg font-semibold">{title}</h2>
      <p className="mb-4 text-sm text-muted-foreground">{description}</p>
      <div className="flex flex-col gap-3">{children}</div>
    </section>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-muted-foreground">{children}</p>;
}

function FragmentCard({
  fragment: f,
  people,
  action,
  onDone,
}: {
  fragment: Fragment;
  people: Person[];
  action: string;
  onDone: (status: string) => void;
}) {
  return (
    <Card className="gap-3 py-4">
      <CardHeader className="px-4">
        <CardTitle className="text-base">
          {f.personName ?? `Voice ${f.label.replace('speaker_', '')}`}
          {f.isMe && (
            <Badge variant="secondary" className="ml-2">
              you
            </Badge>
          )}
        </CardTitle>
        <CardDescription>
          <Link to={`/recordings/${encodeURIComponent(f.recordingId)}`} className="hover:text-foreground hover:underline">
            {when(f.startedAt ?? f.createdAt, f.recordingId)}
            {f.app ? ` · ${f.app}` : ''}
          </Link>
          {` · ${f.words} words · ${f.label}`}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3 px-4">
        <audio controls preload="none" src={sampleUrl(f.recordingId, f.label)} className="h-9 w-full max-w-md" />
        <PersonPicker
          people={people}
          initialPersonId={f.personId}
          action={action}
          onSubmit={async (ref) => {
            const result = await api.assignVoice(f.recordingId, f.label, ref);
            onDone(result.status);
          }}
        />
      </CardContent>
    </Card>
  );
}

function ProfilesTable({ profiles, people, onChange }: { profiles: Profile[]; people: Person[]; onChange: (message: string) => void }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Profile</TableHead>
          <TableHead>Whose voice</TableHead>
          <TableHead className="text-right" />
        </TableRow>
      </TableHeader>
      <TableBody>
        {profiles.map((p) => (
          <TableRow key={p.id} className="align-top">
            <TableCell>
              <div className="font-mono text-sm">{p.id}</div>
              <div className="text-xs text-muted-foreground">
                {p.libraryName ?? ''}
                {p.inLibrary === false && ' · missing in ElevenLabs'}
                {p.recordings > 0 && ` · in ${p.recordings} recording${p.recordings === 1 ? '' : 's'}`}
              </div>
            </TableCell>
            <TableCell>
              {p.personId === null && (
                <Badge variant="outline" className="mb-2">
                  not linked
                </Badge>
              )}
              <PersonPicker
                people={people}
                initialPersonId={p.personId}
                action="Link"
                onSubmit={async (ref) => {
                  await api.linkProfile(p.id, ref);
                  onChange(`Profile ${p.id} linked.`);
                }}
              />
            </TableCell>
            <TableCell className="text-right">
              <DeleteProfileButton id={p.id} onDeleted={() => onChange(`Profile ${p.id} deleted from the speaker library.`)} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

export function DeleteProfileButton({ id, onDeleted }: { id: string; onDeleted: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <Button
      variant="ghost"
      size="sm"
      className="text-destructive"
      disabled={busy}
      onClick={async () => {
        if (!confirm(`Delete profile ${id} from the ElevenLabs speaker library? This cannot be undone.`)) return;
        setBusy(true);
        try {
          await api.deleteProfile(id);
          onDeleted();
        } catch (error) {
          alert(error instanceof Error ? error.message : String(error));
        } finally {
          setBusy(false);
        }
      }}
    >
      Delete
    </Button>
  );
}
