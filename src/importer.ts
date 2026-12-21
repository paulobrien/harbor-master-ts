import {
  extractIpaArchive,
  MAX_IPA_BYTES,
  type ExtractedIpaData,
  type ImportWorkerRequest,
  type ImportWorkerResponse,
} from './importer-core';
import { decodedPngToTexture, type TextureSource } from './png';

export interface GameAssets {
  background: TextureSource;
  sprites: TextureSource;
  music: Blob;
  sounds: Record<string, Blob>;
  levelText: string;
}

async function extractInWorker(file: File): Promise<ExtractedIpaData | null> {
  if (typeof Worker === 'undefined') return null;
  let worker: Worker;
  try {
    worker = new Worker(new URL('./importer-worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }
  try {
    return await new Promise<ExtractedIpaData | null>((resolve, reject) => {
      let settled = false;
      const finishResolve = (value: ExtractedIpaData | null) => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      const finishReject = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };

      // Install handlers synchronously before any await so a fast worker load
      // failure during a slow file.arrayBuffer() read is never missed.
      worker.onmessage = (event: MessageEvent<ImportWorkerResponse>) => {
        const data = event.data;
        if (data && data.ok) finishResolve(data.result);
        else finishReject(new Error(data?.error || 'Could not open this IPA. Please select the original Harbor Master HD IPA.'));
      };
      worker.onerror = (event) => {
        event.preventDefault?.();
        finishResolve(null);
      };
      worker.onmessageerror = () => {
        finishResolve(null);
      };

      file.arrayBuffer().then(
        (buffer) => {
          if (settled) return;
          try {
            worker.postMessage({ buffer } satisfies ImportWorkerRequest, [buffer]);
          } catch {
            finishResolve(null);
          }
        },
        (error) => {
          finishReject(error instanceof Error ? error : new Error('Could not open this IPA. Please select the original Harbor Master HD IPA.'));
        },
      );
    });
  } finally {
    worker.onmessage = null;
    worker.onerror = null;
    worker.onmessageerror = null;
    worker.terminate();
  }
}

/** Read an original Harbor Master HD IPA entirely on this device. */
export async function importIpa(file: File): Promise<GameAssets> {
  if (file.size > MAX_IPA_BYTES) throw new Error('This file is too large to be a supported game IPA.');
  const extracted = await extractInWorker(file) ?? extractIpaArchive(await file.arrayBuffer());
  const [background, sprites] = await Promise.all([
    decodedPngToTexture(extracted.background),
    decodedPngToTexture(extracted.sprites),
  ]);
  const sounds: Record<string, Blob> = {};
  for (const [shortName, wav] of Object.entries(extracted.sounds)) {
    sounds[shortName] = new Blob([wav], { type: 'audio/wav' });
  }
  const music = new Blob([extracted.music], { type: 'audio/mpeg' });
  return { background, sprites, music, sounds, levelText: extracted.levelText };
}
