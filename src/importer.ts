import {
  extractIpaArchive,
  MAX_IPA_SIZE,
  type ExtractedIpaData,
  type ImportWorkerRequest,
  type ImportWorkerResponse,
} from './importer-core';
import { decodedPngToImage } from './png';

export interface GameAssets {
  background: HTMLImageElement;
  sprites: HTMLImageElement;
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
    const buffer = await file.arrayBuffer();
    return await new Promise<ExtractedIpaData | null>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<ImportWorkerResponse>) => {
        const data = event.data;
        if (data && data.ok) resolve(data.result);
        else reject(new Error(data?.error || 'Could not open this IPA. Please select the original Harbor Master HD IPA.'));
      };
      worker.onerror = (event) => {
        event.preventDefault?.();
        resolve(null);
      };
      worker.onmessageerror = () => {
        resolve(null);
      };
      try {
        worker.postMessage({ buffer } satisfies ImportWorkerRequest, [buffer]);
      } catch {
        resolve(null);
      }
    });
  } finally {
    worker.terminate();
  }
}

/** Read an original Harbor Master HD IPA entirely on this device. */
export async function importIpa(file: File): Promise<GameAssets> {
  if (file.size > MAX_IPA_SIZE) throw new Error('This file is too large to be a supported game IPA.');
  const extracted = await extractInWorker(file) ?? await extractIpaArchive(await file.arrayBuffer());
  const [background, sprites] = await Promise.all([
    decodedPngToImage(extracted.background),
    decodedPngToImage(extracted.sprites),
  ]);
  const sounds: Record<string, Blob> = {};
  for (const [shortName, wav] of Object.entries(extracted.sounds)) {
    sounds[shortName] = new Blob([wav], { type: 'audio/wav' });
  }
  const music = new Blob([extracted.music], { type: 'audio/mpeg' });
  return { background, sprites, music, sounds, levelText: extracted.levelText };
}
