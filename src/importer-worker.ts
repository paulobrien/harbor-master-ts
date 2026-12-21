import {
  collectTransferables,
  extractIpaArchive,
  type ImportWorkerRequest,
  type ImportWorkerResponse,
} from './importer-core';

interface WorkerScope {
  addEventListener(type: 'message', listener: (event: MessageEvent<ImportWorkerRequest>) => void): void;
  postMessage(message: ImportWorkerResponse, transfer?: Transferable[]): void;
}

const workerScope = self as unknown as WorkerScope;

workerScope.addEventListener('message', async (event) => {
  try {
    const result = await extractIpaArchive(event.data.buffer, { encodePng: true });
    workerScope.postMessage({ ok: true, result }, collectTransferables(result));
  } catch (error) {
    const message = error instanceof Error
      ? error.message
      : 'Could not open this IPA. Please select the original Harbor Master HD IPA.';
    workerScope.postMessage({ ok: false, error: message });
  }
});
