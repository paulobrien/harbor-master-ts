import { isValidStoredAssetBundle, type StoredAssetBundle } from './importer';

export const ASSET_DB_NAME = 'harbor-master-standalone';
export const ASSET_STORE_NAME = 'files';
export const ASSET_BUNDLE_KEY = 'hd-assets';
export const SOURCE_ARCHIVE_KEY = 'hd-ipa';

export interface StoredAssetsLookup {
  bundle?: StoredAssetBundle;
  source?: File;
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(ASSET_DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(ASSET_STORE_NAME)) {
        request.result.createObjectStore(ASSET_STORE_NAME);
      }
    };
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

/**
 * Read the versioned pre-extracted bundle and the recoverable source archive
 * in a single read-only transaction. Invalid or outdated bundle records are
 * discarded while preserving the source archive for offline recovery.
 */
export async function readStoredAssets(): Promise<StoredAssetsLookup> {
  const db = await openDb();
  let rawBundle: unknown;
  let rawSource: unknown;
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(ASSET_STORE_NAME, 'readonly');
      const store = transaction.objectStore(ASSET_STORE_NAME);
      const bundleReq = store.get(ASSET_BUNDLE_KEY);
      const sourceReq = store.get(SOURCE_ARCHIVE_KEY);
      bundleReq.onsuccess = () => { rawBundle = bundleReq.result; };
      sourceReq.onsuccess = () => { rawSource = sourceReq.result; };
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }

  let bundle: StoredAssetBundle | undefined;
  if (rawBundle !== undefined) {
    if (isValidStoredAssetBundle(rawBundle)) {
      bundle = rawBundle;
    } else {
      await deleteStoredBundle().catch(() => {});
    }
  }
  const source = rawSource instanceof Blob
    ? (rawSource instanceof File ? rawSource : new File([rawSource], 'harbor-hd-assets.zip', { type: 'application/zip' }))
    : undefined;
  return { bundle, source };
}

/**
 * Write the full pre-extracted bundle (and optionally update the recoverable
 * source archive) in a single IndexedDB transaction so a crash or quota error
 * never leaves partial data or corrupts the previously stored archive.
 */
export async function storeAssetBundle(bundle: StoredAssetBundle, sourceArchive?: File): Promise<void> {
  if (!isValidStoredAssetBundle(bundle)) {
    throw new Error('Cannot store an invalid asset bundle.');
  }
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(ASSET_STORE_NAME, 'readwrite');
      const store = transaction.objectStore(ASSET_STORE_NAME);
      store.put(bundle, ASSET_BUNDLE_KEY);
      if (sourceArchive !== undefined) {
        store.put(sourceArchive, SOURCE_ARCHIVE_KEY);
      }
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

/** Discard a corrupt or invalid pre-extracted bundle record while keeping the source archive intact. */
export async function deleteStoredBundle(): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction(ASSET_STORE_NAME, 'readwrite');
      transaction.objectStore(ASSET_STORE_NAME).delete(ASSET_BUNDLE_KEY);
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}
