import { Unzip, UnzipInflate, UnzipPassThrough, type UnzipFile } from 'fflate';
import { decodeApplePngData, type DecodedPngData } from './png';

const MiB = 1024 * 1024;
export const MAX_IPA_BYTES = 120 * MiB;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 64 * MiB;
const MAX_CAF_ENTRIES = 64;
const MAX_CAF_BYTES = 4 * MiB;
const STREAM_CHUNK_BYTES = 4 * 1024;

const REQUIRED_ASSET_LIMITS: ReadonlyArray<readonly [name: string, suffix: string, maxBytes: number]> = [
  ['hmhd0001-texture.png', '/hmhd0001-texture.png', 16 * MiB],
  ['spritesTexture.png', '/spritestexture.png', 16 * MiB],
  ['hmhd0001.lvl', '/hmhd0001.lvl', 1 * MiB],
  ['HarborMasterSeagulls.mp3', '/harbormasterseagulls.mp3', 16 * MiB],
];

class ImportLimitError extends Error {}

export interface ExtractedIpaData {
  background: DecodedPngData;
  sprites: DecodedPngData;
  music: Uint8Array<ArrayBuffer>;
  sounds: Record<string, Uint8Array<ArrayBuffer>>;
  levelText: string;
}

export interface ImportWorkerRequest {
  buffer: ArrayBuffer;
}

export type ImportWorkerResponse =
  | { ok: true; result: ExtractedIpaData }
  | { ok: false; error: string };

function hasZipEocd(bytes: Uint8Array): boolean {
  if (bytes.length < 22) return false;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
      return true;
    }
  }
  return false;
}

function concatChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 1 && chunks[0].byteLength === totalBytes) return chunks[0];
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

function toOwnedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  return new Uint8Array(bytes);
}

function extractIpaEntries(archiveBytes: Uint8Array): Record<string, Uint8Array> {
  if (!hasZipEocd(archiveBytes)) throw new Error('Invalid ZIP archive');

  const files: Record<string, Uint8Array> = {};
  const matchedRequired = new Set<string>();
  let cafCount = 0;
  let totalUncompressedBytes = 0;
  let pendingEntries = 0;
  let abortError: Error | undefined;

  const fail = (error: Error): never => {
    abortError ??= error;
    throw abortError;
  };

  const unzipper = new Unzip((entry: UnzipFile) => {
    if (abortError) return;
    const lower = entry.name.toLowerCase();
    if (!lower.startsWith('payload/')) return;

    let entryLimit = 0;
    const required = REQUIRED_ASSET_LIMITS.find(([, suffix]) => lower.endsWith(suffix));
    if (required) {
      const [canonicalName, , maxBytes] = required;
      if (matchedRequired.has(canonicalName)) {
        fail(new ImportLimitError(`This IPA contains duplicate ${canonicalName} entries.`));
      }
      matchedRequired.add(canonicalName);
      entryLimit = maxBytes;
    } else if (lower.endsWith('.caf')) {
      if (cafCount >= MAX_CAF_ENTRIES) {
        fail(new ImportLimitError(`This IPA contains too many sound files (maximum ${MAX_CAF_ENTRIES}).`));
      }
      cafCount++;
      entryLimit = MAX_CAF_BYTES;
    } else {
      return;
    }

    if (typeof entry.originalSize === 'number') {
      if (entry.originalSize > entryLimit) {
        fail(new ImportLimitError(`The archive entry ${entry.name} exceeds the maximum allowed size.`));
      }
      if (totalUncompressedBytes + entry.originalSize > MAX_TOTAL_UNCOMPRESSED_BYTES) {
        fail(new ImportLimitError('This IPA exceeds the maximum allowed uncompressed size.'));
      }
    }

    const chunks: Uint8Array[] = [];
    let entryBytes = 0;
    let finished = false;
    pendingEntries++;

    entry.ondata = (err, chunk, final) => {
      if (err) {
        fail(err);
      }
      if (abortError) {
        entry.terminate();
        throw abortError;
      }
      if (chunk && chunk.byteLength > 0) {
        entryBytes += chunk.byteLength;
        totalUncompressedBytes += chunk.byteLength;
        if (entryBytes > entryLimit) {
          entry.terminate();
          fail(new ImportLimitError(`The archive entry ${entry.name} exceeds the maximum allowed size.`));
        }
        if (totalUncompressedBytes > MAX_TOTAL_UNCOMPRESSED_BYTES) {
          entry.terminate();
          fail(new ImportLimitError('This IPA exceeds the maximum allowed uncompressed size.'));
        }
        chunks.push(chunk);
      }
      if (final && !finished) {
        finished = true;
        pendingEntries--;
        files[entry.name] = concatChunks(chunks, entryBytes);
      }
    };

    entry.start();
  });

  unzipper.register(UnzipPassThrough);
  unzipper.register(UnzipInflate);

  for (let offset = 0; offset < archiveBytes.length; offset += STREAM_CHUNK_BYTES) {
    const end = Math.min(offset + STREAM_CHUNK_BYTES, archiveBytes.length);
    unzipper.push(archiveBytes.subarray(offset, end), end === archiveBytes.length);
    if (abortError) throw abortError;
  }

  if (abortError) throw abortError;
  if (pendingEntries !== 0) throw new Error('Truncated ZIP archive');
  return files;
}

/** Extract and decode IPA assets without DOM dependencies so it can run in a Web Worker or main thread. */
export function extractIpaArchive(buffer: ArrayBuffer): ExtractedIpaData {
  let files: Record<string, Uint8Array>;
  try {
    files = extractIpaEntries(new Uint8Array(buffer));
  } catch (error) {
    if (error instanceof ImportLimitError) throw error;
    throw new Error('Could not open this IPA. Please select the original Harbor Master HD IPA.', { cause: error });
  }
  const find = (name: string): Uint8Array => {
    const key = Object.keys(files).find(k => k.toLowerCase().endsWith('/' + name.toLowerCase()));
    if (!key) throw new Error(`This IPA is missing ${name}. Please choose Harbor Master HD 2.0.1.`);
    return files[key];
  };
  const levelText = new TextDecoder().decode(find('hmhd0001.lvl'));
  const background = decodeApplePngData(find('hmhd0001-texture.png'));
  const sprites = decodeApplePngData(find('spritesTexture.png'));
  const sounds: Record<string, Uint8Array<ArrayBuffer>> = {};
  for (const [name, data] of Object.entries(files)) {
    if (!name.toLowerCase().endsWith('.caf')) continue;
    try {
      const shortName = name.slice(name.lastIndexOf('/') + 1).replace(/\.caf$/i, '');
      sounds[shortName] = pcmCafToWavBytes(data);
    } catch (error) {
      // Preserve playability if an individual sound uses an unsupported encoding.
      console.warn('Skipping unsupported game sound:', name, error);
    }
  }
  const music = toOwnedBytes(find('HarborMasterSeagulls.mp3'));
  return { background, sprites, music, sounds, levelText };
}

/** Collect unique ArrayBuffers from extracted IPA data for zero-copy postMessage transfer. */
export function collectTransferables(data: ExtractedIpaData): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  const add = (view: ArrayBufferView) => {
    if (view.buffer instanceof ArrayBuffer) seen.add(view.buffer);
  };
  add(data.background.kind === 'rgba' ? data.background.rgba : data.background.bytes);
  add(data.sprites.kind === 'rgba' ? data.sprites.rgba : data.sprites.bytes);
  add(data.music);
  for (const wav of Object.values(data.sounds)) add(wav);
  return [...seen];
}

/** Convert the game's uncompressed Core Audio files to WAV bytes for browser playback. */
export function pcmCafToWavBytes(caf: Uint8Array): Uint8Array<ArrayBuffer> {
  const d = new DataView(caf.buffer, caf.byteOffset, caf.byteLength);
  const tag = (i: number, count = 4) => String.fromCharCode(...caf.subarray(i, i + count));
  if (caf.length < 8 || tag(0) !== 'caff') throw new Error('Not a CAF file');
  let channels = 0, sampleRate = 0, bits = 0, flags = 0, data: Uint8Array | undefined;
  for (let p = 8; p + 12 <= caf.length;) {
    const id = tag(p);
    const chunkSize = Number(d.getBigInt64(p + 4));
    if (chunkSize < 0 || !Number.isSafeInteger(chunkSize) || p + 12 + chunkSize > caf.length) throw new Error('Invalid CAF chunk');
    const at = p + 12;
    if (id === 'desc' && chunkSize >= 32) {
      sampleRate = d.getFloat64(at);
      if (tag(at + 8) !== 'lpcm') throw new Error('Unsupported CAF audio');
      flags = d.getUint32(at + 12);
      channels = d.getUint32(at + 24);
      bits = d.getUint32(at + 28);
    } else if (id === 'data' && chunkSize >= 4) data = caf.subarray(at + 4, at + chunkSize);
    p = at + chunkSize;
  }
  if (!data || !channels || !sampleRate || bits !== 16 || (flags & 1)) throw new Error('Unsupported CAF PCM format');
  const pcm = new Uint8Array(data);
  // CAF flag 2 indicates little-endian data. WAV PCM must be little endian.
  if (!(flags & 2)) for (let i = 0; i + 1 < pcm.length; i += 2) [pcm[i], pcm[i + 1]] = [pcm[i + 1], pcm[i]];
  const wav = new Uint8Array(44 + pcm.length), w = new DataView(wav.buffer);
  const put = (i: number, s: string) => { for (let j = 0; j < s.length; j++) wav[i + j] = s.charCodeAt(j); };
  put(0, 'RIFF'); w.setUint32(4, 36 + pcm.length, true); put(8, 'WAVE');
  put(12, 'fmt '); w.setUint32(16, 16, true); w.setUint16(20, 1, true);
  w.setUint16(22, channels, true); w.setUint32(24, sampleRate, true);
  w.setUint32(28, sampleRate * channels * 2, true); w.setUint16(32, channels * 2, true);
  w.setUint16(34, 16, true); put(36, 'data'); w.setUint32(40, pcm.length, true);
  wav.set(pcm, 44);
  return wav;
}
