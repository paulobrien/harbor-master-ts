import { Unzip, UnzipInflate, UnzipPassThrough, type UnzipFile } from 'fflate';
import { decodeApplePngBlob, loadImage, type TextureSource } from './png';

export const ASSET_BUNDLE_VERSION = 1;

export interface GameAssets {
  background: TextureSource;
  sprites: TextureSource;
  music: Blob;
  sounds: Record<string, Blob>;
  levelText: string;
}

export interface StoredAssetBundle {
  version: number;
  levelText: string;
  background: Blob;
  sprites: Blob;
  music: Blob;
  sounds: Record<string, Blob>;
}

export interface ImportedGame {
  assets: GameAssets;
  bundle: StoredAssetBundle;
}

function isNonEmptyBlob(value: unknown): value is Blob {
  return value instanceof Blob && value.size > 0;
}

/** Validate that a record read from IndexedDB matches the current bundle schema. */
export function isValidStoredAssetBundle(value: unknown): value is StoredAssetBundle {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  if (record.version !== ASSET_BUNDLE_VERSION) return false;
  if (typeof record.levelText !== 'string' || record.levelText.length === 0) return false;
  if (!isNonEmptyBlob(record.background) || !isNonEmptyBlob(record.sprites) || !isNonEmptyBlob(record.music)) {
    return false;
  }
  if (typeof record.sounds !== 'object' || record.sounds === null || Array.isArray(record.sounds)) {
    return false;
  }
  for (const sound of Object.values(record.sounds as Record<string, unknown>)) {
    if (!isNonEmptyBlob(sound)) return false;
  }
  return true;
}

/** Hydrate runtime GameAssets directly from a pre-extracted IndexedDB bundle. */
export async function hydrateAssetBundle(bundle: StoredAssetBundle): Promise<GameAssets> {
  const [background, sprites] = await Promise.all([
    loadImage(bundle.background),
    loadImage(bundle.sprites),
  ]);
  return {
    background,
    sprites,
    music: bundle.music,
    sounds: bundle.sounds,
    levelText: bundle.levelText,
  };
}

const MiB = 1024 * 1024;
const MAX_IPA_BYTES = 120 * MiB;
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

/** Read an original Harbor Master HD IPA entirely on this device and return both hydrated assets and a storable bundle. */
export async function importIpaWithBundle(file: File): Promise<ImportedGame> {
  if (file.size > MAX_IPA_BYTES) throw new Error('This file is too large to be a supported game IPA.');
  let files: Record<string, Uint8Array>;
  try {
    files = extractIpaEntries(new Uint8Array(await file.arrayBuffer()));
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
  const [backgroundBlob, spritesBlob] = await Promise.all([
    decodeApplePngBlob(find('hmhd0001-texture.png')),
    decodeApplePngBlob(find('spritesTexture.png')),
  ]);
  const sounds: Record<string, Blob> = {};
  for (const [name, data] of Object.entries(files)) {
    if (!name.toLowerCase().endsWith('.caf')) continue;
    try {
      const shortName = name.slice(name.lastIndexOf('/') + 1).replace(/\.caf$/i, '');
      sounds[shortName] = pcmCafToWav(data);
    } catch (error) {
      // Preserve playability if an individual sound uses an unsupported encoding.
      console.warn('Skipping unsupported game sound:', name, error);
    }
  }
  const music = new Blob([new Uint8Array(find('HarborMasterSeagulls.mp3'))], { type: 'audio/mpeg' });
  const bundle: StoredAssetBundle = {
    version: ASSET_BUNDLE_VERSION,
    levelText,
    background: backgroundBlob,
    sprites: spritesBlob,
    music,
    sounds,
  };
  const assets = await hydrateAssetBundle(bundle);
  return { assets, bundle };
}

/** Read an original Harbor Master HD IPA entirely on this device. */
export async function importIpa(file: File): Promise<GameAssets> {
  return (await importIpaWithBundle(file)).assets;
}

/** Convert the game's uncompressed Core Audio files to WAV for browser playback. */
function pcmCafToWav(caf: Uint8Array): Blob {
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
  return new Blob([wav], { type: 'audio/wav' });
}
