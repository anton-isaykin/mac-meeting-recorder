import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MultipartError, readUpload } from '../src/multipart.ts';

const BOUNDARY = 'MeetingRecorder-test-boundary';
const encoder = new TextEncoder();

function body(parts: [name: string, value: string | Uint8Array][], end = `\r\n--${BOUNDARY}--\r\n`): Uint8Array {
  const chunks: Uint8Array[] = [];
  parts.forEach(([name, value], i) => {
    const file = value instanceof Uint8Array;
    chunks.push(
      encoder.encode(
        `${i === 0 ? '' : '\r\n'}--${BOUNDARY}\r\nContent-Disposition: form-data; name="${name}"` +
          (file ? `; filename="a.m4a"\r\nContent-Type: audio/mp4` : '') +
          '\r\n\r\n',
      ),
    );
    chunks.push(file ? value : encoder.encode(value));
  });
  chunks.push(encoder.encode(end));
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.byteLength, 0));
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** The body as a stream of chunks of `size` bytes, like a network delivers it. */
function stream(bytes: Uint8Array, size: number): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream({
    pull(controller) {
      if (offset >= bytes.byteLength) return controller.close();
      controller.enqueue(bytes.slice(offset, offset + size));
      offset += size;
    },
  });
}

async function read(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  return new Uint8Array(chunks.flatMap((c) => [...c]));
}

const audio = new Uint8Array(5000).map((_, i) => (i * 7) % 256);
const contentType = `multipart/form-data; boundary=${BOUNDARY}`;

test('reads the fields and streams the file, whatever the chunk size', async () => {
  const bytes = body([
    ['metadata', '{"id":"rec-1"}'],
    ['levels', '{"windowMs":100,"mic":[-20],"system":[-90]}'],
    ['audio', audio],
  ]);
  for (const size of [1, 3, 64, 4096, bytes.byteLength]) {
    const upload = await readUpload(stream(bytes, size), contentType, bytes.byteLength, 'audio');
    assert.equal(upload.fields.get('metadata'), '{"id":"rec-1"}');
    assert.equal(upload.fields.get('levels'), '{"windowMs":100,"mic":[-20],"system":[-90]}');
    assert.equal(upload.fileBytes, audio.byteLength);
    assert.deepEqual(await read(upload.file), audio, `chunk size ${size}`);
  }
});

test('accepts a quoted boundary and a file that contains the boundary text without the CRLF', async () => {
  const tricky = encoder.encode(`--${BOUNDARY}\n--${BOUNDARY}\r--${BOUNDARY}--\r\n`);
  const bytes = body([['audio', tricky]]);
  const upload = await readUpload(stream(bytes, 7), `multipart/form-data; boundary="${BOUNDARY}"`, bytes.byteLength, 'audio');
  assert.deepEqual(await read(upload.file), tricky);
});

test('refuses a body without the file part', async () => {
  const bytes = body([['metadata', '{}']]);
  await assert.rejects(readUpload(stream(bytes, 10), contentType, bytes.byteLength, 'audio'), /No "audio" part/);
});

test('refuses a body that is not multipart', async () => {
  await assert.rejects(readUpload(stream(audio, 10), 'audio/mp4', audio.byteLength, 'audio'), (e: unknown) => {
    return e instanceof MultipartError && e.status === 415;
  });
});

test('the file stream fails when the file is not the last part', async () => {
  const bytes = body([
    ['audio', audio],
    ['metadata', '{}'],
  ]);
  const upload = await readUpload(stream(bytes, 100), contentType, bytes.byteLength, 'audio');
  await assert.rejects(read(upload.file), MultipartError);
});

test('the file stream fails when the Content-Length is wrong', async () => {
  const bytes = body([['audio', audio]]);
  const short = await readUpload(stream(bytes, 100), contentType, bytes.byteLength - 10, 'audio');
  await assert.rejects(read(short.file), MultipartError);
  const long = await readUpload(stream(bytes, 100), contentType, bytes.byteLength + 10, 'audio');
  await assert.rejects(read(long.file), MultipartError);
});
