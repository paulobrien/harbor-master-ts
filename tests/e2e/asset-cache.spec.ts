import { expect, test, type Page } from '@playwright/test';
import { syntheticGame, syntheticLevel } from './fixtures';

const bundleUrl = '**/game/harbor-hd-assets.zip';
const play = (page: Page) => page.getByRole('button', { name: 'Play Treasure Island' });

async function chooseGame(page: Page, level = syntheticLevel, replace = false) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: replace ? 'Choose a different game file' : 'Add game files' }).click();
  await (await chooser).setFiles({ name: 'local.ipa', mimeType: 'application/zip', buffer: syntheticGame(level) });
  await expect(play(page)).toBeEnabled();
}

async function startEmpty(page: Page) {
  await page.route(bundleUrl, route => route.fulfill({ status: 404 }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'Add game files' })).toBeVisible();
}

type Fault = 'legacy' | 'version' | 'image' | 'level' | 'missing source';
async function inspectStorage(page: Page, fault?: Fault) {
  return page.evaluate(mode => new Promise<{ source: boolean; level: string | null; valid: boolean }>((resolve, reject) => {
    const open = indexedDB.open('harbor-master-standalone', 1);
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction('files', mode ? 'readwrite' : 'readonly');
      const store = tx.objectStore('files');
      const source = store.get('hd-ipa');
      const cached = store.get('hd-assets');
      cached.onsuccess = () => {
        if (!mode) return;
        const bundle = cached.result;
        if (mode === 'legacy') {
          store.delete('hd-assets');
          store.delete('hd-ipa-revision');
          return;
        }
        if (mode === 'missing source') store.delete('hd-ipa');
        if (mode === 'version' || mode === 'missing source') bundle.version++;
        if (mode === 'image') bundle.background = new Blob(['unreadable'], { type: 'image/png' });
        if (mode === 'level') bundle.levelText = 'no docks';
        store.put(bundle, 'hd-assets');
      };
      tx.oncomplete = () => {
        const b = cached.result;
        resolve({
          source: source.result instanceof Blob && source.result.size > 0,
          level: b?.levelText ?? null,
          valid: b?.version === 1 && b.background instanceof Blob && b.background.size > 10
            && b.sprites instanceof Blob && b.music instanceof Blob && !!b.sounds,
        });
      };
      tx.onabort = () => reject(tx.error);
      db.close();
    };
  }), fault);
}

async function expectSaved(page: Page, level = syntheticLevel) {
  await expect.poll(() => inspectStorage(page)).toEqual({ source: true, valid: true, level });
}

test('returning visits use prepared assets without a network download, worker or archive read', async ({ page }) => {
  await startEmpty(page);
  await chooseGame(page);
  await expectSaved(page);
  const attempted: string[] = [];
  page.on('worker', worker => attempted.push(worker.url()));
  page.on('request', request => {
    if (request.url().endsWith('/game/harbor-hd-assets.zip')) attempted.push(request.url());
  });
  await page.addInitScript(() => {
    File.prototype.arrayBuffer = async () => { throw new Error('Archive must not be read'); };
  });
  await page.reload();
  await play(page).click();
  await expect(page.getByLabel('Treasure Island harbor game')).toBeVisible();
  expect(attempted).toEqual([]);
});

for (const fault of ['legacy', 'version', 'image', 'level'] as const) {
  test(`offline launch rebuilds the cache from the local file after a ${fault} issue`, async ({ page, context }) => {
    await startEmpty(page);
    await chooseGame(page);
    await expectSaved(page);
    await page.evaluate(() => navigator.serviceWorker.ready);
    await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
    await inspectStorage(page, fault);
    await page.unroute(bundleUrl);
    await page.addInitScript(() => {
      File.prototype.arrayBuffer = async () => { throw new Error('Offline recovery should run in the worker'); };
    });
    await context.setOffline(true);
    await page.reload();
    await play(page).click();
    await expect(page.getByLabel('Treasure Island harbor game')).toBeVisible();
    await expectSaved(page);
  });
}

test('a deployment bundle can recover a broken cache with no local archive', async ({ page }) => {
  await startEmpty(page);
  await chooseGame(page);
  await expectSaved(page);
  await inspectStorage(page, 'missing source');
  const level = syntheticLevel.replace('512 434', '550 434');
  await page.route(bundleUrl, route => route.fulfill({ contentType: 'application/zip', body: syntheticGame(level) }));
  await page.reload();
  await expect(play(page)).toBeEnabled();
  await expectSaved(page, level);
});

async function holdWrite(page: Page, which: 'archive' | 'cache') {
  await page.evaluate(target => {
    const open = indexedDB.open.bind(indexedDB);
    let remaining = target === 'archive' ? 1 : 2;
    indexedDB.open = (...args) => {
      if (--remaining > 0) return open(...args);
      indexedDB.open = open;
      const request = open(...args);
      Object.defineProperty(request, 'onsuccess', {
        set(handler) {
          request.addEventListener('success', () => {
            window.addEventListener('release-write', () => handler.call(request), { once: true });
            document.body.dataset.write = 'pending';
          });
        },
      });
      return request;
    };
  }, which);
}

test('Play is ready while the first background write is pending', async ({ page }) => {
  await startEmpty(page);
  await holdWrite(page, 'archive');
  await chooseGame(page);
  await expect(page.locator('body')).toHaveAttribute('data-write', 'pending');
  await play(page).click();
  await expect(page.getByLabel('Treasure Island harbor game')).toBeVisible();
  await page.evaluate(() => window.dispatchEvent(new Event('release-write')));
  await expectSaved(page);
});

test('a delayed cache write cannot override a replacement from another tab', async ({ page, context }) => {
  await startEmpty(page);
  await holdWrite(page, 'cache');
  await chooseGame(page);
  await expect(page.locator('body')).toHaveAttribute('data-write', 'pending');
  const other = await context.newPage();
  await other.goto('/');
  await expectSaved(other);
  const replacement = syntheticLevel.replace('512 434', '540 434');
  await chooseGame(other, replacement, true);
  await expectSaved(other, replacement);
  await page.evaluate(() => window.dispatchEvent(new Event('release-write')));
  await expectSaved(page, replacement);
  await page.reload();
  await expect(play(page)).toBeEnabled();
  await expectSaved(page, replacement);
});

test('a failed replacement transaction leaves the previous archive and cache together', async ({ page }) => {
  await startEmpty(page);
  await chooseGame(page);
  await expectSaved(page);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const req = put.call(this, value, key);
      if (key === 'hd-ipa') this.transaction.abort();
      return req;
    };
  });
  await chooseGame(page, syntheticLevel.replace('512 434', '560 434'), true);
  await expect(page.getByRole('status').first()).toContainText('could not save the game files');
  await expectSaved(page);
  await inspectStorage(page, 'version');
  await page.reload();
  await expectSaved(page);
});

test('if caching the replacement fails, the new archive replaces the old cache and works offline', async ({ page, context }) => {
  await startEmpty(page);
  await chooseGame(page);
  await expectSaved(page);
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (value, key) {
      const req = put.call(this, value, key);
      if (key === 'hd-assets') this.transaction.abort();
      return req;
    };
  });
  const level = syntheticLevel.replace('512 434', '580 434');
  await chooseGame(page, level, true);
  await expect.poll(() => inspectStorage(page)).toEqual({ source: true, valid: false, level: null });
  await page.evaluate(() => navigator.serviceWorker.ready);
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
  await context.setOffline(true);
  await page.reload();
  await expect(play(page)).toBeEnabled();
  await expectSaved(page, level);
});
