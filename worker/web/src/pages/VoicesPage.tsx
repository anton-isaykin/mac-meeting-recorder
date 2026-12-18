import { Trash2 } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { api, profileSampleUrl, sampleUrl } from '@/api';
import type { Fragment, Person, Profile } from '@/api';
import { ErrorNote, Muted, Notice, PageTitle, PlayButton, Section, Time } from '@/components/common';
import { PersonPicker } from '@/components/PersonPicker';
import { AddToElevenLabs, AddingNote, SamplePlayer, addLine, useNaming, voiceKey } from '@/components/voices';
import type { Adding } from '@/components/voices';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { duration, plural, shortError, when } from '@/lib/format';
import { useData } from '@/lib/useData';

/** A profile as the page shows it: what the worker knows of it, and what the ElevenLabs library says. */
interface ProfileRow {
  id: string;
  personId: string | null;
  personName: string | null;
  recordings: number;
  /** The profile's name in ElevenLabs; null when it is not there, or the library is not read yet. */
  libraryName: string | null;
  /** null while the library is not read (or could not be). */
  inLibrary: boolean | null;
}

export function VoicesPage() {
  const voices = useData(api.voices);
  const people = useData(api.people);
  // What ElevenLabs itself holds takes a moment to ask: the page does not wait for it.
  const library = useData(api.library);
  // The library as it was read is older than the last change: a profile added since is not missing.
  const [libraryStale, setLibraryStale] = useState(false);
  useEffect(() => setLibraryStale(false), [library.data]);
  const [note, setNote] = useState<string | null>(null);
  const reloadAll = () => {
    voices.reload();
    people.reload();
    setLibraryStale(true);
    library.reload();
  };
  const { set } = voices;
  const naming = useNaming((recordingId, speakers) => {
    // The rows of the voices that have a name now go at once; the rest of the page follows when it is loaded again.
    const named = new Set(speakers.filter((s) => s.personId !== null).map((s) => s.label));
    set((v) => ({ ...v, fragments: v.fragments.filter((f) => f.personId !== null || f.recordingId !== recordingId || !named.has(f.label)) }));
    reloadAll();
  }, (problem) => setNote(addLine(problem)));
  const done = (message: string | null) => {
    setNote(message);
    reloadAll();
  };
  const fragments = voices.data?.fragments ?? [];
  const unknown = fragments.filter((f) => f.personId === null);
  const everyone = people.data ?? [];
  // The voices on their way to ElevenLabs that no row below says so for.
  const listed = new Set(fragments.filter((f) => f.personId !== null).map((f) => voiceKey(f.recordingId, f.label)));
  const adding = Object.entries(naming.adding).flatMap(([key, who]) => (listed.has(key) ? [] : [who]));

  const names = library.data?.names ?? null;
  const known = voices.data?.profiles ?? [];
  const profiles: ProfileRow[] = [
    // A profile the library did not have when it was read may have been added since: not "missing" yet.
    ...known.map((p: Profile) => ({ ...p, libraryName: names?.[p.id] ?? null, inLibrary: !names ? null : p.id in names ? true : libraryStale ? null : false })),
    // Profiles made on the ElevenLabs website that no recording has met yet.
    ...Object.entries(names ?? {})
      .filter(([id]) => !known.some((p) => p.id === id))
      .map(([id, libraryName]) => ({ id, personId: null, personName: null, recordings: 0, libraryName, inLibrary: true })),
  ].sort((a, b) => (a.id < b.id ? -1 : 1));

  return (
    <>
      <PageTitle title="Voices" />
      <ErrorNote error={voices.error ?? people.error} />
      {library.data?.error && <ErrorNote error={`Could not load the ElevenLabs profiles: ${library.data.error}`} />}
      <Notice text={note} onClose={() => setNote(null)} />
      {!voices.data && !voices.error && <Muted>Loading…</Muted>}
      {voices.data && (
        <>
          <Section
            title="Unknown voices"
            description="Voices ElevenLabs did not recognize. Naming one adds the sample you heard last to ElevenLabs, so the next call recognizes the voice."
          >
            {unknown.length === 0 ? (
              <Muted>All voices are named.</Muted>
            ) : (
              <UnknownTable
                fragments={unknown}
                people={everyone}
                onName={(f, ref, sample) => naming.name(f.recordingId, f.label, ref, sample)}
                onSkip={async (list) => {
                  try {
                    await api.skipVoices(list.map((f) => ({ recordingId: f.recordingId, label: f.label })));
                    set((v) => ({ ...v, fragments: v.fragments.filter((x) => !list.includes(x)) }));
                    done(null);
                  } catch (error) {
                    setNote(shortError(error instanceof Error ? error.message : String(error)));
                  }
                }}
              />
            )}
            {adding.length > 0 && (
              <p className="mt-2 text-sm">
                <AddingNote who={[...new Set(adding)].join(', ')} />
              </p>
            )}
          </Section>

          <NotInElevenLabs fragments={fragments} minSpeechSeconds={voices.data.minSpeechSeconds} naming={naming} onDone={done} />

          <Section
            title="ElevenLabs profiles"
            description="The voices in the ElevenLabs speaker library and whose each one is. A person can have several."
          >
            {profiles.length === 0 ? (
              <Muted>{library.data || library.error ? 'No profiles yet: name a voice above to add the first one.' : 'Loading…'}</Muted>
            ) : (
              <ProfilesTable profiles={profiles} people={everyone} onChange={done} />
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
      <col className="w-24" />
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

/** On a phone (the tables stack): a line of its own under the voice. */
function RecordingCell({ fragment: f, more = 0 }: { fragment: Fragment; more?: number }) {
  return (
    <TableCell className="truncate max-sm:order-2 max-sm:basis-full">
      <Link to={`/recordings/${f.recordingId}`} className="rounded-sm outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring">
        <Time iso={f.startedAt} fallback={f.recordingId} />
      </Link>
      {(f.title ?? f.app) && <span className="text-muted-foreground"> · {f.title ?? f.app}</span>}
      {more > 0 && <span className="text-muted-foreground"> · +{more} more</span>}
    </TableCell>
  );
}

/** How long the voice speaks; on a phone, where there is no header, it says so. */
function SpeechCell({ seconds }: { seconds: number }) {
  return (
    <TableCell className="text-right tabular-nums max-sm:text-muted-foreground">
      <span className="sm:hidden">speaks </span>
      {duration(seconds)}
    </TableCell>
  );
}

function UnknownTable({
  fragments,
  people,
  onName,
  onSkip,
}: {
  fragments: Fragment[];
  people: Person[];
  /** `sample`: which of the voice's samples was heard last. */
  onName: (fragment: Fragment, ref: Parameters<typeof api.nameVoice>[2], sample: number) => Promise<void>;
  onSkip: (fragments: Fragment[]) => Promise<void>;
}) {
  const [samples, setSamples] = useState<Record<string, number>>({});
  const skipAll = () => {
    const question =
      `Leave all ${fragments.length} unknown voices unnamed?\n\n` +
      'They are not offered for naming again and not added to ElevenLabs. On a recording\'s page each can still be named after all.';
    if (confirm(question)) void onSkip(fragments);
  };
  return (
    <>
      <Table stack className="table-fixed sm:min-w-[42rem]">
        <Columns />
        <VoiceHeader last="Who is it" />
        <TableBody>
          {fragments.map((f) => {
            const key = voiceKey(f.recordingId, f.label);
            const name = `Voice ${f.label.replace('speaker_', '')}`;
            const where = `${name} (${when(f.startedAt)})`;
            return (
              <TableRow key={key}>
                <TableCell className="pr-0">
                  <SamplePlayer
                    recordingId={f.recordingId}
                    label={f.label}
                    name={where}
                    sample={samples[key] ?? 0}
                    onSample={(n) => setSamples((all) => ({ ...all, [key]: n }))}
                  />
                </TableCell>
                <TableCell className="font-medium text-muted-foreground max-sm:flex-1" title={f.label}>
                  {name}
                </TableCell>
                <RecordingCell fragment={f} />
                <SpeechCell seconds={f.seconds} />
                <TableCell className="max-sm:order-3 max-sm:basis-full">
                  <div className="flex items-center gap-1">
                    <PersonPicker people={people} action="Name" label={`Who is ${where}`} onSubmit={(ref) => onName(f, ref, samples[key] ?? 0)} />
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-9 shrink-0 px-2 sm:h-7"
                      title="Several people under one label, or nobody worth naming: stop offering this voice"
                      onClick={() => onSkip([f])}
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
      {fragments.length > 1 && (
        <div className="mt-2 flex justify-end">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="h-9 px-2 sm:h-7"
            title="Leave every voice in this list unnamed: they are not offered again and not added to ElevenLabs"
            onClick={skipAll}
          >
            Skip all {plural(fragments.length, 'voice')}
          </Button>
        </div>
      )}
    </>
  );
}

/**
 * People named here whose voice is not in the speaker library yet (often your own): one row per
 * person, with the recording where they speak the longest.
 */
function NotInElevenLabs({
  fragments,
  minSpeechSeconds,
  naming,
  onDone,
}: {
  fragments: Fragment[];
  minSpeechSeconds: number;
  naming: { adding: Adding; register: (recordingId: string, label: string, sample: number, who: string) => Promise<void> };
  onDone: (status: string | null) => void;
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
      <Table stack className="table-fixed sm:min-w-[42rem]">
        <Columns />
        <VoiceHeader last="" />
        <TableBody>
          {rows.map(({ best: f, more }) => (
            <TableRow key={f.personId}>
              <TableCell className="pr-0">
                <PlayButton src={sampleUrl(f.recordingId, f.label)} label={f.personName ?? f.label} />
              </TableCell>
              <TableCell className="truncate font-medium max-sm:flex-1">{f.personName}</TableCell>
              <RecordingCell fragment={f} more={more} />
              <SpeechCell seconds={f.seconds} />
              <TableCell className="max-sm:order-3 max-sm:basis-full">
                <div className="flex flex-wrap items-center gap-1">
                  <AddToElevenLabs
                    tooShort={f.seconds < minSpeechSeconds}
                    adding={voiceKey(f.recordingId, f.label) in naming.adding}
                    onAdd={() => void naming.register(f.recordingId, f.label, 0, f.personName ?? f.label)}
                  />
                  {f.match === 'manual' && (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-9 shrink-0 px-2 sm:h-7"
                      title="Take the name off this voice: it is unknown again and can be named anew or skipped"
                      onClick={async () => {
                        await api.unnameVoice(f.recordingId, f.label).catch(() => {});
                        onDone(null);
                      }}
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

function ProfilesTable({ profiles, people, onChange }: { profiles: ProfileRow[]; people: Person[]; onChange: (message: string) => void }) {
  return (
    <Table stack className="sm:min-w-[36rem]">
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
            <TableCell className="max-sm:flex-1 max-sm:whitespace-normal max-sm:[overflow-wrap:anywhere]">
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
            <TableCell className="text-right tabular-nums max-sm:text-muted-foreground">
              {p.recordings}
              <span className="sm:hidden"> {p.recordings === 1 ? 'recording' : 'recordings'}</span>
            </TableCell>
            <TableCell className="max-sm:order-3 max-sm:basis-full">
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

function DeleteProfileButton({ profile: p, onDone }: { profile: ProfileRow; onDone: (message: string) => void }) {
  const [busy, setBusy] = useState(false);
  const owner = p.personName ?? p.libraryName ?? 'this voice';
  return (
    <Button
      variant="ghost"
      size="icon-xs"
      className="text-muted-foreground hover:text-destructive max-sm:size-8"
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
