// Before a file is uploaded its sound is encoded anew, in the browser: AAC, mono, 64 kbit/s, which is
// plenty for speech and a fraction of what a Voice Memo or a Zoom video weighs. The file's AAC track
// is decoded and encoded frame by frame (WebCodecs), so a recording of several hours never sits in
// memory as plain samples. Where the browser cannot do it, or the file is small enough already,
// the audio track goes up as it is (see audioOnly).
import { readAacTrack } from '../../../src/mp4';
import { audioOnly } from './audioOnly';
import { m4aParts } from './m4a';

const BITRATE = 64_000;
/** A mono track that is not much larger than the target is left as it is. */
const SMALL_ENOUGH = BITRATE * 1.15;
const SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

/**
 * The file as it is uploaded: its sound alone, in mono at 64 kbit/s. `progress` gets the share of
 * the work done, 0 to 1.
 */
export async function leanAudio(file: File, progress: (share: number) => void, signal: AbortSignal): Promise<File> {
  try {
    const encoded = await reencode(file, progress, signal);
    if (encoded) return encoded;
  } catch (error) {
    if (signal.aborted) throw error;
    console.warn('Could not re-encode the audio, uploading its track as it is:', error);
  }
  return audioOnly(file);
}

async function reencode(file: File, progress: (share: number) => void, signal: AbortSignal): Promise<File | null> {
  if (typeof AudioDecoder === 'undefined' || typeof AudioEncoder === 'undefined') return null;
  const read = async (offset: number, length: number) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
  const track = await readAacTrack(read, file.size);
  const count = track.sizes.length;
  const seconds = track.times[count];
  const rateIndex = SAMPLE_RATES.indexOf(track.sampleRate);
  if (count === 0 || seconds <= 0 || rateIndex < 0) return null;
  let bytes = 0;
  for (let i = 0; i < count; i++) bytes += track.sizes[i];
  if (track.channels === 1 && (bytes * 8) / seconds <= SMALL_ENOUGH) return null;

  const from: AudioDecoderConfig = {
    codec: `mp4a.40.${track.objectType}`,
    sampleRate: track.sampleRate,
    numberOfChannels: track.channels,
    // The AudioSpecificConfig: object type, sample rate index, channel configuration.
    description: Uint8Array.of((track.objectType << 3) | (rateIndex >> 1), ((rateIndex & 1) << 7) | (track.channels << 3)),
  };
  const to: AudioEncoderConfig = { codec: 'mp4a.40.2', sampleRate: track.sampleRate, numberOfChannels: 1, bitrate: BITRATE };
  const [canDecode, canEncode] = await Promise.all([AudioDecoder.isConfigSupported(from), AudioEncoder.isConfigSupported(to)]);
  if (!canDecode.supported || !canEncode.supported) return null;

  let failure: unknown = null;
  const sizes: number[] = [];
  const data: BlobPart[] = [];
  let config: Uint8Array | null = null;
  const encoder = new AudioEncoder({
    output: (chunk, metadata) => {
      const description = metadata?.decoderConfig?.description;
      if (description && !config) {
        const view = ArrayBuffer.isView(description) ? description : new Uint8Array(description as ArrayBuffer);
        config = new Uint8Array(view.byteLength);
        config.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
      }
      const frame = new Uint8Array(chunk.byteLength);
      chunk.copyTo(frame);
      sizes.push(frame.length);
      data.push(frame);
    },
    error: (error) => (failure = error),
  });
  encoder.configure(to);
  const decoder = new AudioDecoder({
    output: (audio) => {
      try {
        encoder.encode(mono(audio));
      } catch (error) {
        failure = error;
      } finally {
        audio.close();
      }
    },
    error: (error) => (failure = error),
  });
  decoder.configure(from);

  try {
    // The frames are read from the file a few megabytes at a time.
    for (let k = 0; k < count; ) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      if (failure) throw failure;
      const start = track.offsets[k];
      let end = k + 1;
      while (end < count && track.offsets[end] >= track.offsets[end - 1] && track.offsets[end] + track.sizes[end] - start <= 4 * 1024 * 1024) end++;
      const block = await read(start, track.offsets[end - 1] + track.sizes[end - 1] - start);
      for (let i = k; i < end; i++) {
        const at = track.offsets[i] - start;
        decoder.decode(
          new EncodedAudioChunk({
            type: 'key',
            timestamp: Math.round(track.times[i] * 1e6),
            duration: Math.round((track.times[i + 1] - track.times[i]) * 1e6),
            data: block.subarray(at, at + track.sizes[i]),
          }),
        );
      }
      k = end;
      // Not faster than the codecs work.
      while ((decoder.decodeQueueSize > 500 || encoder.encodeQueueSize > 500) && !failure) await new Promise((r) => setTimeout(r, 5));
      progress(k / count);
    }
    await decoder.flush();
    await encoder.flush();
    if (failure) throw failure;
  } finally {
    if (decoder.state !== 'closed') decoder.close();
    if (encoder.state !== 'closed') encoder.close();
  }
  if (!config || sizes.length === 0) return null;
  const name = file.name.replace(/\.[^.]+$/, '') + '.m4a';
  return new File(m4aParts({ sampleRate: track.sampleRate, channels: 1, bitrate: BITRATE, config, sizes, data }), name, {
    type: 'audio/mp4',
    lastModified: file.lastModified,
  });
}

/** The same sound in one channel: the average of all of them. */
function mono(audio: AudioData): AudioData {
  const frames = audio.numberOfFrames;
  const mix = new Float32Array(frames);
  const plane = new Float32Array(frames);
  for (let channel = 0; channel < audio.numberOfChannels; channel++) {
    audio.copyTo(plane, { planeIndex: channel, format: 'f32-planar' });
    for (let i = 0; i < frames; i++) mix[i] += plane[i];
  }
  if (audio.numberOfChannels > 1) for (let i = 0; i < frames; i++) mix[i] /= audio.numberOfChannels;
  return new AudioData({ format: 'f32', sampleRate: audio.sampleRate, numberOfFrames: frames, numberOfChannels: 1, timestamp: audio.timestamp, data: mix });
}
