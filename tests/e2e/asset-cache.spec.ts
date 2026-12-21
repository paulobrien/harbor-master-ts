import { expect, test } from '@playwright/test';
import { syntheticGame } from './fixtures';

async function readIdbKeys(page: import('@playwright/test').Page) {
  return page.evaluate(() => new Promise<{ bundle: unknown; source: boolean }>((resolve, reject) => {
    const req = indexedDB.open('harbor-master-standalone', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('files')) {
        req.result.createObjectStore('files');
      }
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('files', 'readonly');
      const store = tx.objectStore('files');
      const bundleReq = store.get('hd-assets');
      const sourceReq = store.get('hd-ipa');
      tx.oncomplete = () => {
        const b = bundleReq.result;
        resolve({
          bundle: b ? {
            version: b.version,
            hasLevelText: typeof b.levelText === 'string' && b.levelText.length > 0,
            hasBackground: b.background instanceof Blob && b.background.size > 0,
            hasSprites: b.sprites instanceof Blob && b.sprites.size > 0,
            hasMusic: b.music instanceof Blob && b.music.size > 0,
            hasSounds: typeof b.sounds === 'object' && b.sounds !== null,
          } : null,
          source: sourceReq.result instanceof Blob && sourceReq.result.size > 0,
        });
        db.close();
      };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  }));
}

test('returning visit hydrates from versioned IndexedDB bundle without re-extracting an archive', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();

  await expect.poll(() => readIdbKeys(page)).toEqual({
    bundle: {
      version: 1,
      hasLevelText: true,
      hasBackground: true,
      hasSprites: true,
      hasMusic: true,
      hasSounds: true,
    },
    source: true,
  });

  // Unroute network bundle and instrument Blob.prototype.arrayBuffer to verify
  // that returning visits hydrate pre-extracted blobs without calling importIpa.
  await page.unroute('**/game/harbor-hd-assets.zip');
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({ status: 404 }));
  await page.addInitScript(() => {
    const w = window as unknown as { __arrayBufferCalls?: number };
    w.__arrayBufferCalls = 0;
    const original = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function (...args) {
      w.__arrayBufferCalls = (w.__arrayBufferCalls ?? 0) + 1;
      return original.apply(this, args);
    };
  });

  await page.reload();
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();
  const arrayBufferCalls = await page.evaluate(() => (window as unknown as { __arrayBufferCalls: number }).__arrayBufferCalls);
  expect(arrayBufferCalls).toBe(0);

  await page.getByRole('button', { name: /Play Treasure Island/ }).click();
  await expect(page.getByLabel('Treasure Island harbor game')).toBeVisible();
});

test('initial load unlocks Play before the background IndexedDB write completes', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as {
      __idbWritePending?: boolean;
      __releaseIdbWrite?: () => void;
    };
    w.__idbWritePending = false;
    let openCount = 0;
    const originalOpen = indexedDB.open.bind(indexedDB);
    indexedDB.open = function (...args: Parameters<typeof indexedDB.open>) {
      openCount += 1;
      // 1st open is readStoredAssets(); 2nd open is storeAssetBundle() in the background.
      if (openCount === 2) {
        const req = originalOpen(...args);
        let realOnSuccess: ((this: IDBRequest<IDBDatabase>, ev: Event) => unknown) | null = null;
        let savedEvent: Event | null = null;
        let ready = false;
        w.__idbWritePending = true;
        w.__releaseIdbWrite = () => {
          w.__idbWritePending = false;
          if (ready && realOnSuccess && savedEvent) {
            realOnSuccess.call(req, savedEvent);
          }
        };
        Object.defineProperty(req, 'onsuccess', {
          configurable: true,
          get() { return realOnSuccess; },
          set(fn) { realOnSuccess = fn; },
        });
        req.addEventListener('success', event => {
          ready = true;
          savedEvent = event;
          if (!w.__idbWritePending && realOnSuccess) {
            realOnSuccess.call(req, event);
          }
        });
        return req;
      }
      return originalOpen(...args);
    };
  });

  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');

  // Play must become visible and enabled even while the background write is paused.
  const playButton = page.getByRole('button', { name: /Play Treasure Island/ });
  await expect(playButton).toBeVisible();
  await expect(playButton).toBeEnabled();
  const stillPending = await page.evaluate(() => (window as unknown as { __idbWritePending: boolean }).__idbWritePending);
  expect(stillPending).toBe(true);

  await page.evaluate(() => (window as unknown as { __releaseIdbWrite: () => void }).__releaseIdbWrite());
  await expect.poll(() => readIdbKeys(page)).toMatchObject({
    bundle: { version: 1, hasLevelText: true },
    source: true,
  });
});

test('legacy hd-ipa record migrates automatically to versioned bundle while retaining hd-ipa', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({ status: 404 }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Add game files/ })).toBeVisible();

  const zipBytes = Array.from(syntheticGame());
  await page.evaluate((bytes) => new Promise<void>((resolve, reject) => {
    const req = indexedDB.open('harbor-master-standalone', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('files')) {
        req.result.createObjectStore('files');
      }
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('files', 'readwrite');
      const file = new File([new Uint8Array(bytes)], 'harbor-hd-assets.zip', { type: 'application/zip' });
      tx.objectStore('files').put(file, 'hd-ipa');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  }), zipBytes);

  await page.reload();
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();

  await expect.poll(() => readIdbKeys(page)).toEqual({
    bundle: {
      version: 1,
      hasLevelText: true,
      hasBackground: true,
      hasSprites: true,
      hasMusic: true,
      hasSounds: true,
    },
    source: true,
  });

  await page.getByRole('button', { name: /Play Treasure Island/ }).click();
  await expect(page.getByLabel('Treasure Island harbor game')).toBeVisible();
});

test('user-imported IPA recovers offline after a bundle schema version mismatch', async ({ page, context }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({ status: 404 }));
  await page.goto('/');
  const addFiles = page.getByRole('button', { name: /Add game files/ });
  await expect(addFiles).toBeVisible();

  const chooser = page.waitForEvent('filechooser');
  await addFiles.click();
  await (await chooser).setFiles({ name: 'player-owned.ipa', mimeType: 'application/zip', buffer: syntheticGame() });
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();

  await expect.poll(() => readIdbKeys(page)).toEqual({
    bundle: {
      version: 1,
      hasLevelText: true,
      hasBackground: true,
      hasSprites: true,
      hasMusic: true,
      hasSounds: true,
    },
    source: true,
  });

  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  // Simulate a future/incompatible bundle schema version while offline.
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const req = indexedDB.open('harbor-master-standalone', 1);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').put({ version: 999, levelText: 'incompatible-schema' }, 'hd-assets');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  }));

  await page.unroute('**/game/harbor-hd-assets.zip');
  await context.setOffline(true);
  await page.reload();

  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();
  await expect.poll(() => readIdbKeys(page)).toEqual({
    bundle: {
      version: 1,
      hasLevelText: true,
      hasBackground: true,
      hasSprites: true,
      hasMusic: true,
      hasSounds: true,
    },
    source: true,
  });

  await page.getByRole('button', { name: /Play Treasure Island/ }).click();
  await expect(page.getByLabel('Treasure Island harbor game')).toBeVisible();
});

test('user-imported IPA recovers offline after an unreadable cached image entry', async ({ page, context }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({ status: 404 }));
  await page.goto('/');
  const addFiles = page.getByRole('button', { name: /Add game files/ });
  await expect(addFiles).toBeVisible();

  const chooser = page.waitForEvent('filechooser');
  await addFiles.click();
  await (await chooser).setFiles({ name: 'player-owned.ipa', mimeType: 'application/zip', buffer: syntheticGame() });
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();

  await expect.poll(() => readIdbKeys(page)).toEqual({
    bundle: {
      version: 1,
      hasLevelText: true,
      hasBackground: true,
      hasSprites: true,
      hasMusic: true,
      hasSounds: true,
    },
    source: true,
  });

  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);

  // Corrupt the cached background PNG blob so schema checks pass but image decode fails.
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const req = indexedDB.open('harbor-master-standalone', 1);
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('files', 'readwrite');
      const store = tx.objectStore('files');
      const getReq = store.get('hd-assets');
      getReq.onsuccess = () => {
        const bundle = getReq.result;
        bundle.background = new Blob([new Uint8Array([0, 1, 2, 3])], { type: 'image/png' });
        store.put(bundle, 'hd-assets');
      };
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  }));

  await page.unroute('**/game/harbor-hd-assets.zip');
  await context.setOffline(true);
  await page.reload();

  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();
  await expect.poll(() => readIdbKeys(page)).toEqual({
    bundle: {
      version: 1,
      hasLevelText: true,
      hasBackground: true,
      hasSprites: true,
      hasMusic: true,
      hasSounds: true,
    },
    source: true,
  });

  await page.getByRole('button', { name: /Play Treasure Island/ }).click();
  await expect(page.getByLabel('Treasure Island harbor game')).toBeVisible();
});

test('invalid stored bundle schema without a local archive falls back to fetching game files', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({ status: 404 }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Add game files/ })).toBeVisible();

  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const req = indexedDB.open('harbor-master-standalone', 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains('files')) {
        req.result.createObjectStore('files');
      }
    };
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('files', 'readwrite');
      tx.objectStore('files').put({ version: 999, levelText: 'invalid' }, 'hd-assets');
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    };
  }));

  await page.unroute('**/game/harbor-hd-assets.zip');
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.reload();
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();

  await expect.poll(() => readIdbKeys(page)).toEqual({
    bundle: {
      version: 1,
      hasLevelText: true,
      hasBackground: true,
      hasSprites: true,
      hasMusic: true,
      hasSounds: true,
    },
    source: true,
  });
});
