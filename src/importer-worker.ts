import { extractIpaArchive, type ImportWorkerResponse, type StoredAssetBundle } from './importer-core';

interface WorkerScope {
  onmessage: (event: MessageEvent<File>) => void;
  onmessageerror: () => void;
  postMessage(message: ImportWorkerResponse, transfer?: Transferable[]): void;
}

const worker = self as unknown as WorkerScope;

worker.onmessageerror = () => worker.postMessage(null);
worker.onmessage = async ({ data: file }) => {
  let result: StoredAssetBundle;
  try {
    result = await extractIpaArchive(file);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not open this IPA.';
    worker.postMessage({ ok: false, error: message });
    return;
  }
  try {
    // Blobs already support structured cloning. Transfer the decoded Apple
    // textures so their full pixel arrays never have to be copied here.
    const pixels = [result.background, result.sprites]
      .flatMap(texture => texture instanceof Blob ? [] : [texture.rgba.buffer]);
    worker.postMessage({ ok: true, result }, pixels);
  } catch {
    worker.postMessage(null);
  }
};
