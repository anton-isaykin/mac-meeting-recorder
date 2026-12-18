import { Check, Copy } from 'lucide-react';
import { useState } from 'react';
import { PageTitle, Section } from '@/components/common';
import { Button } from '@/components/ui/button';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';

/** The MCP tab: how to connect Claude, Claude Code or ChatGPT to the MCP server at /mcp (src/mcp.ts). */
export function ConnectPage() {
  const url = `${window.location.origin}/mcp`;
  return (
    <>
      <PageTitle
        title="MCP"
        tabTitle="Connect Claude or ChatGPT"
        subtitle="Connect Claude or ChatGPT to your calls: they can list them, find them by date or by person, and read whole transcripts."
      />

      <Section title="Server address" description="The one address every app asks for.">
        <CopyLine text={url} />
      </Section>

      <Section title="Claude" description="On claude.ai; the connector then works in the Claude desktop and mobile apps too.">
        <Steps>
          <li>
            Open <Strong>Settings → Connectors</Strong> and choose <Strong>Add custom connector</Strong>.
          </li>
          <li>
            Name: <Strong>Meeting Recorder</Strong>. Remote MCP server URL: the address above. Leave the advanced settings (OAuth client
            ID and secret) empty, then <Strong>Add</Strong>.
          </li>
          <li>
            Choose <Strong>Connect</Strong>. Sign in with the same Google account as on this site and choose <Strong>Allow</Strong>.
          </li>
          <li>
            In a chat, the connector is in the tools menu (<Strong>+</Strong> or the sliders button): keep Meeting Recorder on and just ask.
          </li>
        </Steps>
        <Note>On a Team or Enterprise plan, an owner adds the connector in the organization's settings first; then you connect to it.</Note>
      </Section>

      <Section title="Claude Code">
        <CopyLine text={`claude mcp add --transport http meeting-recorder ${url}`} />
        <Steps className="mt-3">
          <li>
            Run the command above in a terminal (add <Code>--scope user</Code> to have it in every project).
          </li>
          <li>
            In Claude Code type <Code>/mcp</Code>, pick <Strong>meeting-recorder</Strong> and <Strong>Authenticate</Strong>: the browser opens
            this site's sign-in and the Allow page.
          </li>
        </Steps>
        <Note>
          Without a browser, the app's upload token works too: add <Code>--header "Authorization: Bearer &lt;INGEST_TOKEN&gt;"</Code>.
        </Note>
      </Section>

      <Section title="ChatGPT" description="On chatgpt.com with a Plus, Pro, Business, Enterprise or Edu plan. Custom MCP servers need developer mode.">
        <Steps>
          <li>
            Open <Strong>Settings → Apps &amp; Connectors → Advanced settings</Strong> and turn on <Strong>Developer mode</Strong>.
          </li>
          <li>
            Back in <Strong>Apps &amp; Connectors</Strong>, choose <Strong>Create</Strong>.
          </li>
          <li>
            Name: <Strong>Meeting Recorder</Strong>. MCP server URL: the address above. Authentication: <Strong>OAuth</Strong>. Confirm that
            you trust the app and choose <Strong>Create</Strong>.
          </li>
          <li>
            Sign in with the same Google account as on this site and choose <Strong>Allow</Strong>.
          </li>
          <li>
            In a chat, choose <Strong>+ → More → Developer mode</Strong> and turn Meeting Recorder on.
          </li>
        </Steps>
        <Note>In a Business or Enterprise workspace, an admin has to allow developer mode first. Menu names change now and then; look for "connectors" or "apps".</Note>
      </Section>

      <Section title="What it can do" description="Everything is read-only: an app cannot rename, change or delete anything.">
        <Table stack className="sm:min-w-[36rem]">
          <TableHeader>
            <TableRow>
              <TableHead>Tool</TableHead>
              <TableHead className="w-full">What it gives</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {TOOLS.map(([name, what]) => (
              <TableRow key={name}>
                <TableCell className="align-top font-mono text-xs max-sm:basis-full">{name}</TableCell>
                <TableCell className="whitespace-normal max-sm:basis-full">{what}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        <p className="mt-4 text-sm font-medium">Things to ask</p>
        <ul className="mt-1.5 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
          <li>What did we agree on in my last call with Maria?</li>
          <li>List my Zoom calls from December 1 to December 7.</li>
          <li>Summarize yesterday's calls, one paragraph each.</li>
          <li>Who was on my calls last week, and what was each call about?</li>
        </ul>
      </Section>

      <Section title="Access">
        <p className="max-w-3xl text-sm text-muted-foreground">
          An app gets in only after the Google sign-in of an allowed account and your Allow, and only to the MCP server. Its access lasts
          while it is used and ends after 30 days unused. To cut an app off, remove the connector in it.
        </p>
      </Section>
    </>
  );
}

const TOOLS: [string, string][] = [
  [
    'list_calls',
    'Calls, newest first: title, start, app, length, who spoke, whether the transcript is ready. Filters: from and to (a day or a moment), a person who spoke, the app, words in the title.',
  ],
  ['list_people', 'Everyone whose voice is known, with how many calls they were in and when last.'],
  ['get_transcript', 'One call as plain text, turn by turn: the speaker’s name and what they said, without timings.'],
];

function CopyLine({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }
  return (
    <div className="flex max-w-3xl items-center gap-2 rounded-md border bg-muted/40 py-1.5 pr-1.5 pl-3">
      <code className="flex-1 overflow-x-auto font-mono text-[13px] whitespace-nowrap">{text}</code>
      <Button variant="ghost" size="icon-sm" onClick={copy} aria-label={copied ? 'Copied' : 'Copy'} title={copied ? 'Copied' : 'Copy'}>
        {copied ? <Check /> : <Copy />}
      </Button>
    </div>
  );
}

function Steps({ children, className }: { children: React.ReactNode; className?: string }) {
  return <ol className={`max-w-3xl list-decimal space-y-1.5 pl-5 text-sm ${className ?? ''}`}>{children}</ol>;
}

function Strong({ children }: { children: React.ReactNode }) {
  return <span className="font-medium">{children}</span>;
}

function Code({ children }: { children: React.ReactNode }) {
  return <code className="rounded bg-muted px-1 py-0.5 font-mono text-[12px]">{children}</code>;
}

function Note({ children }: { children: React.ReactNode }) {
  return <p className="mt-3 max-w-3xl text-[13px] text-muted-foreground">{children}</p>;
}
