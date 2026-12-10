import { Trash2 } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, profileSampleUrl, sampleUrl } from '@/api';
import type { Fragment, Person, Profile } from '@/api';
import { ErrorNote, Muted, Notice, PageTitle, PlayButton, Section, Time } from '@/components/common';
import { PersonPicker } from '@/components/PersonPicker';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { duration, when } from '@/lib/format';
import { useData } from '@/lib/useData';
import { AddToElevenLabs } from './RecordingPage';

export function VoicesPage() {
  const voices = useData(api.voices);
  const people = useData(api.people);
  const [note, setNote] = useState<string | null>(null);
  const done = (message: string) => {
    setNote(message);
    voices.reload();
    people.reload();
  };
  const fragments = voices.data?.fragments ?? [];
  const unknown = fragments.filter((f) => f.personId === null);
  const everyone = people.data ?? [];
  const libraryError = voices.data?.libraryError;

  return (
    <>
      <PageTitle title="Voices" />
      <ErrorNote error={voices.error ?? people.error} />
      {libraryError && <ErrorNote error={`Could not load the ElevenLabs profiles: ${libraryError}`} />}
      <Notice text={note} onClose={() => setNote(null)} />
      {!voices.data && !voices.error && <Muted>Loading…</Muted>}
      {voices.data && (
        <>
          <Section
            title="Unknown voices"
            description="Voices ElevenLabs did not recognize. Naming one adds it to ElevenLabs, so the next call recognizes it."
          >
            {unknown.length === 0 ? (
              <Muted>All voices are named.</Muted>
            ) : (
              <UnknownTable fragments={unknown} people={everyone} onDone={done} />
            )}
          </Section>

          <NotInElevenLabs fragments={fragments} minSpeechSeconds={voices.data.minSpeechSeconds} onDone={done} />

          <Section
            title="ElevenLabs profiles"
            description="The voices in the ElevenLabs speaker library and whose each one is. A person can have several."
          >
            {voices.data.profiles.length === 0 ? (
              <Muted>No profiles yet: name a voice above to add the first one.</Muted>
            ) : (
              <ProfilesTable profiles={voices.data.profiles} people={everyone} onChange={done} />
            )}
          </Section>
        </>
      )}
    </>
  );
}

/** Shared column widths, so the voice tables line up under each other. */
function Columns() {
  return (
    <colgroup>
      <col className="w-10" />
      <col className="w-32" />
      <col />
      <col className="w-20" />
      <col className="w-[21rem]" />
    </colgroup>
  );
}

function VoiceHeader({ last }: { last: string }) {
  return (
    <TableHeader>
      <TableRow>
        <TableHead className="pr-0">
          <span className="sr-only">Listen</span>
        </TableHead>
        <TableHead>Voice</TableHead>
        <TableHead>Recording</TableHead>
        <TableHead className="text-right" title="How long this voice speaks">
          Speech
        </TableHead>
        <TableHead>{last}</TableHead>
      </TableRow>
    </TableHeader>
  );
}

function RecordingCell({ fragment: f, more = 0 }: { fragment: Fragment; more?: number }) {
  return (
    <TableCell className="truncate">
      <Link to={`/recordings/${f.recordingId}`} className="rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">
        <Time iso={f.startedAt} fallback={f.recordingId} />
      </Link>
      {f.app && <span className="text-muted-foreground"> · {f.app}</span>}
      {more > 0 && <span className="text-muted-foreground"> · +{more} more</span>}
    </TableCell>
  );
}

function UnknownTable({ fragments, people, onDone }: { fragments: Fragment[]; people: Person[]; onDone: (status: string) => void }) {
  return (
    <Table className="min-w-[39rem] table-fixed">
      <Columns />
      <VoiceHeader last="Who is it" />
      <TableBody>
        {fragments.map((f) => {
          const name = `Voice ${f.label.replace('speaker_', '')}`;
          const where = `${name} (${when(f.startedAt)})`;
          return (
            <TableRow key={`${f.recordingId}/${f.label}`}>
              <TableCell className="pr-0">
                <PlayButton src={sampleUrl(f.recordingId, f.label)} label={where} />
              </TableCell>
              <TableCell className="font-medium text-muted-foreground" title={f.label}>
                {name}
              </TableCell>
              <RecordingCell fragment={f} />
              <TableCell className="text-right tabular-nums">{duration(f.seconds)}</TableCell>
              <TableCell>
                <div className="flex items-center gap-1">
                  <PersonPicker
                    people={people}
                    action="Name"
                    label={`Who is ${where}`}
                    onSubmit={async (ref) => onDone((await api.assignVoice(f.recordingId, f.label, ref)).status)}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-7 shrink-0 px-2"
                    title="Several people under one label, or nobody worth naming: stop offering this voice"
                    onClick={async () => onDone((await api.skipVoice(f.recordingId, f.label, true)).status)}
                  >
                    Skip
                  </Button>
                </div>
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

/**
 * People named here whose voice is not in the speaker library yet (often your own): one row per
 * person, with the recording where they speak the longest.
 */
function NotInElevenLabs({
  fragments,
  minSpeechSeconds,
  onDone,
}: {
  fragments: Fragment[];
  minSpeechSeconds: number;
  onDone: (status: string) => void;
}) {
  const byPerson = new Map<string, Fragment[]>();
  for (const f of fragments) {
    if (f.personId === null) continue;
    byPerson.set(f.personId, [...(byPerson.get(f.personId) ?? []), f]);
  }
  if (byPerson.size === 0) return null;
  const rows = [...byPerson.values()].map((list) => ({ best: list.reduce((a, b) => (b.seconds > a.seconds ? b : a)), more: list.length - 1 }));
  return (
    <Section
      title="Not in ElevenLabs yet"
      description="People with a name here whose voice ElevenLabs does not know yet: yours, or voices with too little solo speech to add."
    >
      <Table className="min-w-[39rem] table-fixed">
        <Columns />
        <VoiceHeader last="" />
        <TableBody>
          {rows.map(({ best: f, more }) => (
            <TableRow key={f.personId}>
              <TableCell className="pr-0">
                <PlayButton src={sampleUrl(f.recordingId, f.label)} label={f.personName ?? f.label} />
              </TableCell>
              <TableCell className="truncate font-medium">{f.personName}</TableCell>
              <RecordingCell fragment={f} more={more} />
              <TableCell className="text-right tabular-nums">{duration(f.seconds)}</TableCell>
              <TableCell>
                <div className="flex flex-wrap items-center gap-1">
                  <AddToElevenLabs
                    tooShort={f.seconds < minSpeechSeconds}
                    onAdd={async () => onDone((await api.assignVoice(f.recordingId, f.label, { personId: f.personId! })).status)}
                  />
                  {f.match === 'manual' && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-7 shrink-0 px-2"
                      title="Take the name off this voice: it is unknown again and can be named anew or skipped"
                      onClick={async () => onDone((await api.unnameVoice(f.recordingId, f.label)).status)}
                    >
                      Remove name
                    </Button>
                  )}
                </div>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Section>
  );
}

function ProfilesTable({ profiles, people, onChange }: { profiles: Profile[]; people: Person[]; onChange: (message: string) => void }) {
  return (
    <Table className="min-w-[36rem]">
      <TableHeader>
        <TableRow>
          <TableHead className="w-0 pr-0">
            <span className="sr-only">Listen</span>
          </TableHead>
          <TableHead className="w-full">Profile</TableHead>
          <TableHead className="text-right" title="Recordings in which ElevenLabs recognized this profile">
            Recordings
          </TableHead>
          <TableHead className="w-[18rem]">Whose voice</TableHead>
          <TableHead className="w-0">
            <span className="sr-only">Delete</span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {profiles.map((p) => (
          <TableRow key={p.id}>
            <TableCell className="pr-0">
              <PlayButton src={profileSampleUrl(p.id)} label={`the voice of profile ${p.id}`} />
            </TableCell>
            <TableCell>
              <span className="font-mono text-xs">{p.id}</span>
              {p.libraryName && p.libraryName !== p.personName && (
                <span className="text-muted-foreground" title="The profile's name in ElevenLabs">
                  {' '}
                  · {p.libraryName}
                </span>
              )}
              {p.inLibrary === false && (
                <Badge variant="outline" className="ml-2 border-destructive/40 text-destructive">
                  Missing in ElevenLabs
                </Badge>
              )}
            </TableCell>
            <TableCell className="text-right tabular-nums">{p.recordings}</TableCell>
            <TableCell>
              <PersonPicker
                key={`${p.personId}:${p.personName}`}
                people={people}
                initialName={p.personName ?? ''}
                action={p.personId ? 'Reassign' : 'Link'}
                label={`Whose voice is profile ${p.id}`}
                onSubmit={async (ref) => {
                  await api.linkProfile(p.id, ref);
                  onChange(`Profile ${p.id} now belongs to ${'name' in ref ? ref.name : (people.find((x) => x.id === ref.personId)?.displayName ?? 'that person')}.`);
                }}
              />
            </TableCell>
            <TableCell className="pl-0">
              <DeleteProfileButton profile={p} onDone={onChange} />
            </TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function DeleteProfileButton({ profile: p, onDone }: { profile: Profile; onDone: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const owner = p.personName ?? p.libraryName ?? 'this voice';
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className="text-muted-foreground hover:text-destructive"
      disabled={busy}
      title={`Delete profile ${p.id} from ElevenLabs`}
      aria-label={`Delete profile ${p.id} (${owner}) from ElevenLabs`}
      onClick={async () => {
        const question =
          `Delete ${owner}'s ElevenLabs profile ${p.id}?\n\n` +
          'Future calls will not recognize the voice by this profile; past transcripts keep their names. This cannot be undone.';
        if (!confirm(question)) return;
        setBusy(true);
        try {
          await api.deleteProfile(p.id);
          onDone(`Deleted ${owner}'s profile ${p.id} from ElevenLabs.`);
        } catch (error) {
          onDone(`Could not delete profile ${p.id}: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          setBusy(false);
        }
      }}
    >
      <Trash2 />
    </Button>
  );
}
