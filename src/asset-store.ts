import { ASSET_BUNDLE_VERSION, type StoredAssetBundle } from './importer';
import { MAX_PNG_PIXELS } from './png';

const STORE = 'files';
const CACHE = 'hd-assets';
const SOURCE = 'hd-ipa';
const REVISION = 'hd-ipa-revision';

function nonEmptyBlob(value: unknown): value is Blob {
  return value instanceof Blob && value.size > 0;
}

function validTexture(value: unknown): boolean {
  if (nonEmptyBlob(value)) return value.type === 'image/png';
  if (!value || typeof value !== 'object') return false;
  const { width, height, rgba } = value as Record<string, unknown>;
  return typeof width === 'number' && Number.isInteger(width) && width > 0
    && typeof height === 'number' && Number.isInteger(height) && height > 0
    && width * height <= MAX_PNG_PIXELS
    && rgba instanceof Uint8ClampedArray && rgba.length === width * height * 4;
}

export function isValidStoredAssetBundle(value: unknown): value is StoredAssetBundle {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  return record.version === ASSET_BUNDLE_VERSION
    && typeof record.levelText === 'string' && record.levelText.length > 0
    && validTexture(record.background) && validTexture(record.sprites)
    && nonEmptyBlob(record.music) && record.music.type === 'audio/mpeg'
    && !!record.sounds && typeof record.sounds === 'object'
    && Object.getPrototypeOf(record.sounds) === Object.prototype
    && Object.values(record.sounds).every(sound => nonEmptyBlob(sound) && sound.type === 'audio/wav');
}

async function withStore<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => T): Promise<T> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open('harbor-master-standalone', 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      tx.onabort = () => reject(tx.error);
      try {
        const result = run(tx.objectStore(STORE));
        tx.oncomplete = () => resolve(result);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  } finally {
    db.close();
  }
}

// A failed cache read must not prevent an independent read of the archive.
export async function readStoredBundle(): Promise<StoredAssetBundle | undefined> {
  const { result: bundle } = await withStore('readonly', store => store.get(CACHE));
  return isValidStoredAssetBundle(bundle) ? bundle : undefined;
}

export async function readStoredArchive() {
  const { source, revision } = await withStore('readonly', store => ({
    source: store.get(SOURCE),
    revision: store.get(REVISION),
  }));
  const raw: unknown = source.result;
  if (!nonEmptyBlob(raw)) return;
  const file = raw instanceof File ? raw : new File([raw], 'harbor-hd-assets.zip', { type: 'application/zip' });
  return { file, revision: Number(revision.result ?? 0) };
}

// Save the validated archive first. If this fails the previous game stays
// intact. If only the optional cache runs out of space, offline play still works.
export async function storeArchive(file: File): Promise<number> {
  let revision = 0;
  await withStore('readwrite', store => {
    const previous = store.get(REVISION);
    previous.onsuccess = () => {
      revision = Number(previous.result ?? 0) + 1;
      store.put(revision, REVISION);
    };
    store.put(file, SOURCE);
    store.delete(CACHE);
  });
  return revision;
}

export async function storeAssetBundle(bundle: StoredAssetBundle, revision: number): Promise<void> {
  if (!isValidStoredAssetBundle(bundle)) return;
  await withStore('readwrite', store => {
    const current = store.get(REVISION);
    current.onsuccess = () => {
      // A replacement in another tab can win while recovery is decoding.
      if (Number(current.result ?? 0) !== revision) return;
      try { store.put(bundle, CACHE); }
      catch { store.transaction.abort(); }
    };
  });
}
