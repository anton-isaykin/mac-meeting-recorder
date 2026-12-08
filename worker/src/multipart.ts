// Streaming reader for the multipart/form-data body of POST /recording.
//
// The small text parts (metadata, levels) come first and are read into memory; the audio part must
// be the last one, and it is handed on as a stream of known length, so an hour-long call is never
// held in the worker's memory (request.formData() would buffer all of it).

/** A malformed upload; `status` is the HTTP status to answer with. */
export class MultipartError extends Error {
  readonly status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export interface Upload {
  /** The text parts before the file part, by field name. */
  fields: Map<string, string>;
  /** The file part's content: exactly `fileBytes` bytes. It errors if the body does not end properly. */
  file: ReadableStream<Uint8Array>;
  fileBytes: number;
}

/** Text parts larger than this in total are refused (levels of a 3-hour call are about 1 MB). */
const MAX_FIELDS_BYTES = 8 * 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/**
 * Reads the parts up to `fileField`, which must be the last part, and returns the rest as a stream.
 * `contentLength` is the length of the whole body (the file's length is derived from it).
 */
export async function readUpload(
  body: ReadableStream<Uint8Array>,
  contentType: string,
  contentLength: number,
  fileField: string,
): Promise<Upload> {
  const match = /^multipart\/form-data\s*;.*\bboundary=(?:"([^"]+)"|([^\s;]+))/i.exec(contentType);
  if (!match) throw new MultipartError('Send multipart/form-data', 415);
  const boundary = match[1] ?? match[2];
  const delimiter = encoder.encode(`\r\n--${boundary}`);
  const trailer = encoder.encode(`\r\n--${boundary}--\r\n`);

  const reader = body.getReader();
  let buffer: Uint8Array = new Uint8Array(0);
  let dropped = 0; // bytes of the body before buffer[0]

  const fill = async (): Promise<void> => {
    const { done, value } = await reader.read();
    if (done) throw new MultipartError(`The body ended before the "${fileField}" part`);
    buffer = concat(buffer, value);
    if (buffer.byteLength > MAX_FIELDS_BYTES) {
      throw new MultipartError(`The parts before "${fileField}" are too large; send "${fileField}" last`, 413);
    }
  };
  /** Finds `pattern` at or after `from`, reading more of the body as needed. */
  const find = async (pattern: Uint8Array, from: number): Promise<number> => {
    for (;;) {
      const index = indexOf(buffer, pattern, from);
      if (index >= 0) return index;
      await fill();
    }
  };

  try {
    // The first delimiter has no leading CRLF; anything before it (a preamble) is ignored.
    let position = (await find(delimiter.subarray(2), 0)) + delimiter.byteLength - 2;
    const fields = new Map<string, string>();
    for (;;) {
      while (buffer.byteLength < position + 2) await fill();
      if (buffer[position] === 0x2d && buffer[position + 1] === 0x2d) {
        throw new MultipartError(`No "${fileField}" part`);
      }
      const headersEnd = await find(CRLFCRLF, position);
      const headers = decoder.decode(buffer.subarray(position + 2, headersEnd));
      const name = /\bname="([^"]*)"/i.exec(headers)?.[1];
      if (name === undefined) throw new MultipartError('A part has no Content-Disposition name');
      const start = headersEnd + 4;
      if (name === fileField) {
        const fileBytes = contentLength - dropped - start - trailer.byteLength;
        if (fileBytes <= 0) throw new MultipartError(`The "${fileField}" part is empty or the Content-Length is wrong`);
        const head = buffer.subarray(start);
        dropped += buffer.byteLength;
        buffer = new Uint8Array(0);
        return { fields, file: fileStream(reader, head, fileBytes, delimiter, trailer, fileField), fileBytes };
      }
      const end = await find(delimiter, start);
      fields.set(name, decoder.decode(buffer.subarray(start, end)));
      position = end + delimiter.byteLength;
      // Keep the buffer short: drop everything before the next part.
      dropped += position;
      buffer = buffer.slice(position);
      position = 0;
    }
  } catch (error) {
    reader.cancel().catch(() => {});
    throw error;
  }
}

const CRLFCRLF = encoder.encode('\r\n\r\n');

/**
 * Passes on exactly `size` bytes, then checks that the body ends with the closing delimiter.
 * A delimiter inside the file means another part follows it, which is refused.
 */
function fileStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  head: Uint8Array,
  size: number,
  delimiter: Uint8Array,
  trailer: Uint8Array,
  fileField: string,
): ReadableStream<Uint8Array> {
  let pending: Uint8Array | null = head.byteLength > 0 ? head : null;
  let sent = 0;
  let tail: Uint8Array = new Uint8Array(0);
  let carry: Uint8Array = new Uint8Array(0); // the end of the previous chunk, for a delimiter split across chunks
  const notLast = () => new MultipartError(`Data after the "${fileField}" part; it must be the last part`);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        let chunk: Uint8Array;
        if (pending) {
          chunk = pending;
          pending = null;
        } else {
          const { done, value } = await reader.read();
          if (done) {
            if (sent < size || !equal(tail, trailer)) {
              controller.error(
                new MultipartError(
                  `The body does not end right after the "${fileField}" part (it must be the last part, and the Content-Length must be exact)`,
                ),
              );
            } else {
              controller.close();
            }
            return;
          }
          chunk = value;
        }
        const take = Math.min(chunk.byteLength, size - sent);
        if (take < chunk.byteLength) tail = concat(tail, chunk.subarray(take));
        const data = chunk.subarray(0, take);
        const seam = concat(carry, data.subarray(0, delimiter.byteLength - 1));
        if (tail.byteLength > trailer.byteLength || indexOf(seam, delimiter, 0) >= 0 || indexOf(data, delimiter, 0) >= 0) {
          controller.error(notLast());
          await reader.cancel().catch(() => {});
          return;
        }
        if (take > 0) {
          const keep = delimiter.byteLength - 1;
          carry = data.byteLength >= keep ? data.slice(-keep) : concat(carry, data).slice(-keep);
          sent += take;
          controller.enqueue(data);
          return;
        }
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.byteLength === 0) return b;
  const out = new Uint8Array(a.byteLength + b.byteLength);
  out.set(a);
  out.set(b, a.byteLength);
  return out;
}

function indexOf(haystack: Uint8Array, needle: Uint8Array, from: number): number {
  const first = needle[0];
  const last = haystack.byteLength - needle.byteLength;
  outer: for (let i = haystack.indexOf(first, from); i >= 0 && i <= last; i = haystack.indexOf(first, i + 1)) {
    for (let j = 1; j < needle.byteLength; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((byte, i) => byte === b[i]);
}
