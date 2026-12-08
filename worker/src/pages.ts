// The browser pages: the list of recordings, and one recording, where you listen to each voice and
// say who it is. Plain HTML with a little inline script; no build step.
import { formatTimestamp } from './dialogue.ts';
import { MATCH_NOTES } from './store.ts';
import type { RecordingRow, SpeakerView } from './store.ts';

export interface PersonOption {
  id: number;
  name: string | null;
  is_me: number;
}

const STYLE = `
:root { --bg: #fbfaf8; --fg: #1d1c1a; --muted: #6e6a64; --line: #e4e0da; --card: #ffffff;
  --accent: #2f5d50; --accent-fg: #ffffff; --warn: #9a5b13; color-scheme: light; }
@media (prefers-color-scheme: dark) {
  :root { --bg: #161514; --fg: #ece9e4; --muted: #a09a92; --line: #2e2c29; --card: #1f1e1c;
    --accent: #7fb8a6; --accent-fg: #10201b; --warn: #e0a55a; color-scheme: dark; }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--fg);
  font: 15px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
main { max-width: 860px; margin: 0 auto; padding: 24px 16px 64px; }
h1 { font-size: 20px; margin: 0 0 4px; }
h2 { font-size: 15px; margin: 32px 0 12px; color: var(--muted); font-weight: 600; }
a { color: var(--accent); }
.meta { color: var(--muted); font-size: 13px; }
table { width: 100%; border-collapse: collapse; }
td, th { text-align: left; padding: 8px 8px 8px 0; border-bottom: 1px solid var(--line); vertical-align: top; }
th { font-size: 12px; color: var(--muted); font-weight: 600; }
.voice { background: var(--card); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; margin-bottom: 10px; }
.voice-head { display: flex; flex-wrap: wrap; gap: 4px 12px; align-items: baseline; }
.voice-name { font-weight: 600; }
.unknown .voice-name { color: var(--warn); }
audio { width: 100%; max-width: 420px; height: 36px; margin: 8px 0 4px; display: block; }
form { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; margin-top: 6px; }
select, input { font: inherit; padding: 5px 8px; border: 1px solid var(--line); border-radius: 6px;
  background: var(--bg); color: var(--fg); min-width: 0; }
input { flex: 1 1 180px; }
button { font: inherit; padding: 5px 12px; border: 0; border-radius: 6px; background: var(--accent);
  color: var(--accent-fg); cursor: pointer; }
button:disabled { opacity: .6; cursor: default; }
.status { font-size: 13px; color: var(--muted); width: 100%; }
.minor { color: var(--muted); font-size: 13px; }
pre { white-space: pre-wrap; word-break: break-word; background: var(--card); border: 1px solid var(--line);
  border-radius: 8px; padding: 14px; font: 13px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace; }
`;

const SCRIPT = `
for (const form of document.querySelectorAll('form[data-label]')) {
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const button = form.querySelector('button');
    const status = form.querySelector('.status');
    const name = form.querySelector('[name=name]').value.trim();
    const person = form.querySelector('[name=person]').value;
    const body = name ? { name } : person ? { personId: Number(person) } : null;
    if (!body) { status.textContent = 'Pick a person or type a name.'; return; }
    button.disabled = true;
    status.textContent = 'Saving…';
    try {
      const response = await fetch(location.pathname + '/speakers/' + encodeURIComponent(form.dataset.label), {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || response.statusText);
      location.reload();
    } catch (error) {
      status.textContent = error.message;
      button.disabled = false;
    }
  });
}
`;

function page(title: string, body: string, script = ''): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)}</title>
<style>${STYLE}</style>
</head>
<body><main>${body}</main>${script ? `<script>${script}</script>` : ''}</body>
</html>`;
}

export function recordingsPage(recordings: (RecordingRow & { unknown_voices: number })[]): string {
  const rows = recordings
    .map((r) => {
      const unknown = r.unknown_voices ? `${r.unknown_voices} to name` : '';
      return `<tr>
  <td><a href="/recordings/${encodeURIComponent(r.id)}">${esc(when(r))}</a></td>
  <td>${esc(r.app ?? '')}</td>
  <td>${r.duration_seconds ? formatTimestamp(r.duration_seconds) : ''}</td>
  <td>${esc(r.status)}</td>
  <td>${unknown}</td>
</tr>`;
    })
    .join('\n');
  const body = `<h1>Recordings</h1>
${
  recordings.length
    ? `<table><thead><tr><th>When</th><th>App</th><th>Length</th><th>Status</th><th>Voices</th></tr></thead><tbody>${rows}</tbody></table>`
    : '<p class="meta">Nothing recorded yet.</p>'
}`;
  return page('Recordings', body);
}

export function recordingPage(recording: RecordingRow, speakers: SpeakerView[], people: PersonOption[]): string {
  const meta = [recording.app, recording.duration_seconds ? formatTimestamp(recording.duration_seconds) : null, recording.language, recording.status]
    .filter(Boolean)
    .map((x) => esc(String(x)))
    .join(' · ');
  const voices = speakers.filter((s) => s.match !== 'minor').map((s) => voiceCard(recording, s, people));
  const minor = speakers.filter((s) => s.match === 'minor');
  const body = `<p class="meta"><a href="/recordings">Recordings</a></p>
<h1>${esc(when(recording))}</h1>
<p class="meta">${meta}</p>
${recording.error ? `<p class="meta">Error: ${esc(recording.error)}</p>` : ''}
<h2>Voices</h2>
${voices.join('\n') || '<p class="meta">Nobody spoke.</p>'}
${minor.length ? `<p class="minor">Also a few words from ${minor.map((s) => esc(s.name)).join(', ')}.</p>` : ''}
<h2>Transcript</h2>
<pre>${esc(recording.transcript ?? '(no transcript yet)')}</pre>`;
  return page(when(recording), body, SCRIPT);
}

function voiceCard(recording: RecordingRow, s: SpeakerView, people: PersonOption[]): string {
  const sample = `/recordings/${encodeURIComponent(recording.id)}/speakers/${encodeURIComponent(s.label)}/sample`;
  const unknown = s.personId === null;
  const options = people
    .map((p) => {
      const label = p.name ?? (p.is_me ? 'Me' : `Person ${p.id}`);
      return `<option value="${p.id}"${p.id === s.personId ? ' selected' : ''}>${esc(label)}</option>`;
    })
    .join('');
  const action = s.anonymous ? 'Save and remember the voice' : 'Save';
  const hint = s.anonymous
    ? 'ElevenLabs did not recognize this voice. Saving registers it in the speaker library, so the next call recognizes it.'
    : '';
  return `<div class="voice${unknown ? ' unknown' : ''}">
  <div class="voice-head">
    <span class="voice-name">${esc(s.name)}</span>
    <span class="meta">${esc(MATCH_NOTES[s.match] ?? s.match)} · ${s.words} words · ${esc(s.label)}</span>
  </div>
  <audio controls preload="none" src="${sample}"></audio>
  <form data-label="${esc(s.label)}">
    <select name="person"><option value="">Who is it?</option>${options}</select>
    <input name="name" placeholder="or a new name" autocomplete="off">
    <button type="submit">${action}</button>
    <span class="status">${esc(hint)}</span>
  </form>
</div>`;
}

function when(r: RecordingRow): string {
  return r.started_at ? r.started_at.replace('T', ' ').slice(0, 16) : r.id;
}

function esc(value: string): string {
  return value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}
