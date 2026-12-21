import { unzipSync } from 'fflate';
import { decodeApplePngData, type DecodedPngData } from './png';

export const MAX_IPA_SIZE = 120 * 1024 * 1024;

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

function toOwnedBytes(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength) {
    return bytes as Uint8Array<ArrayBuffer>;
  }
  return new Uint8Array(bytes);
}

async function maybeEncodeRgbaToPng(decoded: DecodedPngData): Promise<DecodedPngData> {
  if (decoded.kind !== 'rgba' || typeof OffscreenCanvas === 'undefined' || typeof ImageData === 'undefined') {
    return decoded;
  }
  try {
    const canvas = new OffscreenCanvas(decoded.width, decoded.height);
    const ctx = canvas.getContext('2d');
    if (!ctx) return decoded;
    ctx.putImageData(new ImageData(decoded.rgba, decoded.width, decoded.height), 0, 0);
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    return { kind: 'png', bytes: new Uint8Array(await blob.arrayBuffer()) };
  } catch {
    return decoded;
  }
}

/** Extract and decode IPA assets without DOM dependencies so it can run in a Web Worker or main thread. */
export async function extractIpaArchive(
  buffer: ArrayBuffer,
  options: { encodePng?: boolean } = {},
): Promise<ExtractedIpaData> {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(new Uint8Array(buffer), {
      filter: entry => {
        const n = entry.name.toLowerCase();
        return n.startsWith('payload/') && (n.endsWith('/hmhd0001-texture.png') || n.endsWith('/spritestexture.png') || n.endsWith('/hmhd0001.lvl') || n.endsWith('/harbormasterseagulls.mp3') || n.endsWith('.caf'));
      },
    });
  } catch (error) {
    throw new Error('Could not open this IPA. Please select the original Harbor Master HD IPA.', { cause: error });
  }
  const find = (name: string): Uint8Array => {
    const key = Object.keys(files).find(k => k.toLowerCase().endsWith('/' + name.toLowerCase()));
    if (!key) throw new Error(`This IPA is missing ${name}. Please choose Harbor Master HD 2.0.1.`);
    return files[key];
  };
  const levelText = new TextDecoder().decode(find('hmhd0001.lvl'));
  const rawBackground = decodeApplePngData(find('hmhd0001-texture.png'));
  const rawSprites = decodeApplePngData(find('spritesTexture.png'));
  const [background, sprites] = options.encodePng
    ? await Promise.all([maybeEncodeRgbaToPng(rawBackground), maybeEncodeRgbaToPng(rawSprites)])
    : [rawBackground, rawSprites];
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
