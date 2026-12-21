import { extractIpaArchive, type ImportWorkerResponse, type StoredAssetBundle } from './importer-core';
import { textureFromData, type TextureSource } from './png';

export { ASSET_BUNDLE_VERSION, type StoredAssetBundle } from './importer-core';

export interface GameAssets {
  background: TextureSource;
  sprites: TextureSource;
  music: Blob;
  sounds: Record<string, Blob>;
  levelText: string;
}

export async function hydrateAssetBundle(bundle: StoredAssetBundle): Promise<GameAssets> {
  const [background, sprites] = await Promise.all([
    textureFromData(bundle.background), textureFromData(bundle.sprites),
  ]);
  const { levelText, music, sounds } = bundle;
  return { background, sprites, levelText, music, sounds };
}

// Return null only for worker failures. An invalid archive should be rejected
// once, without repeating a potentially expensive decode on the main thread.
async function extractInWorker(file: File): Promise<StoredAssetBundle | null> {
  if (typeof Worker === 'undefined') return null;
  let worker: Worker;
  try {
    worker = new Worker(new URL('./importer-worker.ts', import.meta.url), { type: 'module' });
  } catch {
    return null;
  }

  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<StoredAssetBundle | null>((resolve, reject) => {
      // Install all handlers before yielding, even if the script fails immediately.
      worker.onmessage = ({ data }: MessageEvent<ImportWorkerResponse>) => {
        if (data === null) resolve(null);
        else if (data.ok) resolve(data.result);
        else reject(new Error(data.error));
      };
      worker.onerror = event => {
        event.preventDefault();
        resolve(null);
      };
      worker.onmessageerror = () => resolve(null);
      timeout = setTimeout(() => resolve(null), 30_000);
      // Files are immutable and cloneable. Leave the only archive read to the
      // worker, keeping the original available for fallback and offline storage.
      try { worker.postMessage(file); }
      catch { resolve(null); }
    });
  } finally {
    clearTimeout(timeout);
    worker.terminate();
  }
}

export async function importIpaWithBundle(file: File) {
  const bundle = await extractInWorker(file) ?? await extractIpaArchive(file);
  return { assets: await hydrateAssetBundle(bundle), bundle };
}

export async function importIpa(file: File): Promise<GameAssets> {
  return (await importIpaWithBundle(file)).assets;
}
