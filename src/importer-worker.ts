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

workerScope.addEventListener('message', (event) => {
  try {
    const result = extractIpaArchive(event.data.buffer);
    workerScope.postMessage({ ok: true, result }, collectTransferables(result));
  } catch (error) {
    const message = error instanceof Error
      ? error.message
      : 'Could not open this IPA. Please select the original Harbor Master HD IPA.';
    workerScope.postMessage({ ok: false, error: message });
  }
});
