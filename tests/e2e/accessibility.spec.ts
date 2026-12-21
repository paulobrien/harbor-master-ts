import { AxeBuilder } from '@axe-core/playwright';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { fingerprintLevel } from '../../src/shift-save';
import { syntheticGame, syntheticLevel } from './fixtures';

async function expectReadableText(page: Page) {
  const result = await new AxeBuilder({ page }).withRules(['color-contrast']).analyze();
  const violations = result.violations.map(violation => ({
    id: violation.id,
    nodes: violation.nodes.map(node => ({ target: node.target, summary: node.failureSummary })),
  }));
  expect(violations, JSON.stringify(violations, null, 2)).toEqual([]);
}

async function focusAppearance(control: Locator, surface: string) {
  return control.evaluate((element, surfaceSelector) => {
    const style = getComputedStyle(element);
    const background = getComputedStyle(document.querySelector(surfaceSelector)!).backgroundColor;
    const luminance = (color: string) => {
      const channels = color.match(/[\d.]+/g)!.slice(0, 3).map(Number).map(value => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    };
    const first = luminance(style.outlineColor);
    const second = luminance(background);
    return {
      visible: element.matches(':focus-visible'),
      style: style.outlineStyle,
      width: parseFloat(style.outlineWidth),
      contrast: (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05),
    };
  }, surface);
}

async function expectFocus(control: Locator, surface: string) {
  await expect(control).toBeFocused();
  const appearance = await focusAppearance(control, surface);
  expect(appearance.visible).toBe(true);
  expect(appearance.style).toBe('solid');
  expect(appearance.width).toBeGreaterThanOrEqual(2);
  expect(appearance.contrast).toBeGreaterThanOrEqual(3);
}

test('home and settings text meets contrast requirements', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({ status: 404 }));
  await page.addInitScript(() => localStorage.setItem('harbor-treasure-island-stats-v1', JSON.stringify({
    shifts: 3, totalCargo: 21, best: 10,
  })));
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Add game files/ })).toBeVisible();
  await expect(page.getByRole('status').first()).toContainText('Add your game files');
  await expect(page.getByLabel('Treasure Island statistics')).toBeVisible();
  await expectReadableText(page);
  await page.getByRole('button', { name: /Settings/ }).click();
  await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
  await expectReadableText(page);
});

test('game and pause controls meet contrast requirements', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');
  await page.getByRole('button', { name: /Play Treasure Island/ }).click();
  await expectReadableText(page);
  await page.getByRole('button', { name: 'Fast forward' }).click();
  await expectReadableText(page);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Paused' })).toBeVisible();
  await expectReadableText(page);
});

test('keyboard focus is visible on home controls and settings inputs', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({ status: 404 }));
  await page.goto('/');
  const add = page.getByRole('button', { name: /Add game files/ });
  await expect(add).toBeVisible();
  await page.keyboard.press('Tab');
  await expectFocus(add, '.welcome');
  await page.getByRole('button', { name: /Settings/ }).focus();
  await page.keyboard.press('Enter');
  const music = page.getByLabel(/Music volume/);
  await music.focus();
  await expectFocus(music, '.settings-dialog');
});

test('keyboard focus is visible on the dark game bar and light pause panel', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');
  const play = page.getByRole('button', { name: /Play Treasure Island/ });
  await expect(play).toBeVisible();
  await page.keyboard.press('Tab');
  await expect(play).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  const music = page.getByRole('button', { name: 'Mute music' });
  await expectFocus(music, '.game-bar');
  const speed = page.getByRole('button', { name: 'Fast forward' });
  await speed.focus();
  await expectFocus(speed, '.game-bar');
  await page.keyboard.press('Space');
  await expect(speed).toHaveAttribute('aria-pressed', 'true');
  await expectFocus(speed, '.game-bar');
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  await pause.focus();
  await page.keyboard.press('Enter');
  const resume = page.getByRole('button', { name: 'Resume' });
  await resume.focus();
  await expectFocus(resume, '.overlay-card');
  await page.keyboard.press('Enter');
  await expect(speed).toHaveAttribute('aria-pressed', 'true');
  await speed.click();
  await expect(speed).toHaveAttribute('aria-pressed', 'false');
});

test('reduced motion removes button movement and transitions', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({ status: 404 }));
  await page.goto('/');
  const add = page.getByRole('button', { name: /Add game files/ });
  await add.hover();
  const styles = await add.evaluate(element => ({
    transform: getComputedStyle(element).transform,
    transition: getComputedStyle(element).transitionDuration,
  }));
  expect(styles.transform).toBe('none');
  expect(styles.transition).toBe('0s');
});

test('home actions and game controls remain within narrow viewports', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();
  const widths = [320, 360, 361, 375, 414, 512, 513, 600, 601, 768];
  const outsideViewport = (selector: string) => page.locator(selector).evaluateAll(elements => elements
    .filter(element => element.getClientRects().length > 0)
    .map(element => ({ label: element.getAttribute('aria-label') || element.textContent?.trim(), box: element.getBoundingClientRect().toJSON() }))
    .filter(({ box }) => box.left < -1 || box.right > window.innerWidth + 1));
  for (const width of widths) {
    await page.setViewportSize({ width, height: 640 });
    expect(await outsideViewport('#welcome button')).toEqual([]);
  }
  await page.getByRole('button', { name: /Play Treasure Island/ }).click();
  // Exercise the longest score allowed by the saved-shift format.
  await page.locator('#score').evaluate(element => { element.textContent = '1000000'; });
  for (const width of widths) {
    await page.setViewportSize({ width, height: 640 });
    expect(await outsideViewport('.game-bar button, .game-name, .score')).toEqual([]);
  }
  await page.setViewportSize({ width: 320, height: 640 });
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Paused' })).toBeVisible();
});

test('game screen mounts persistent visually hidden live regions and clears them on exit', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();

  const gameStatus = page.locator('#game-screen [role="status"]');
  const gameAlert = page.locator('#game-screen [role="alert"]');
  await expect(gameStatus).toHaveCount(1);
  await expect(gameAlert).toHaveCount(1);
  await expect(gameStatus).toHaveAttribute('aria-atomic', 'true');
  await expect(gameAlert).toHaveAttribute('aria-atomic', 'true');
  await expect(gameStatus).toHaveText('');
  await expect(gameAlert).toHaveText('');

  await page.getByRole('button', { name: /Play Treasure Island/ }).click();
  await expect(gameStatus).toHaveText('Draw a route from each boat to a matching dock.');
  await expect(gameAlert).toHaveText('');

  const boxes = await Promise.all([gameStatus.boundingBox(), gameAlert.boundingBox()]);
  for (const box of boxes) {
    expect(box).not.toBeNull();
    expect(box!.width).toBeLessThanOrEqual(1);
    expect(box!.height).toBeLessThanOrEqual(1);
  }

  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.getByRole('button', { name: 'Back to harbor' }).click();
  await expect(gameStatus).toHaveText('');
  await expect(gameAlert).toHaveText('');
});

test('live status region announces score milestones and throttles rapid shore bounces', async ({ page }) => {
  const level = `${syntheticLevel}landElement\n4\n0 100\n100 100\n100 0\n0 0\n`;
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(level),
  }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();

  const saveShift = (shift: Record<string, unknown>) => page.evaluate(({ fingerprint, data }) => {
    localStorage.setItem('harbor-auto-dock', '0');
    localStorage.setItem('harbor-master-saved-shift-v1', JSON.stringify({
      version: 1, levelFingerprint: fingerprint, shiftId: 'live-region-test',
      score: 0, nextId: 2, elapsed: 0, spawnIn: 0, lastWarning: 0,
      pressure: { phase: 0, phaseElapsed: 0, spawnElapsed: 0, threshold: 1 },
      activePacing: { from: 0, interval: 9999, maxSmall: 2, maxMedium: 0, maxLarge: 0 },
      ...data,
    }));
  }, { fingerprint: fingerprintLevel(level), data: shift });

  // 1st delivery announces milestone, 2nd delivery does not announce a score milestone.
  await saveShift({
    score: 0,
    ships: [{
      id: 0, x: 512, y: 334, angle: 0, speed: 40, size: 1,
      cargoType: 0, cargo: 2, state: 'unloading', path: [],
      dockIndex: 0, targetDockIndex: null, unloadTime: 0.1, entered: true,
    }],
  });
  await page.reload();
  await page.getByRole('button', { name: /Continue shift/ }).click();
  const gameStatus = page.locator('#game-screen [role="status"]');
  await expect(page.locator('#score')).toHaveText('1', { timeout: 5000 });
  await expect(gameStatus).toHaveText('1 cargo delivered.');

  // 5th delivery announces milestone.
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.getByRole('button', { name: 'Back to harbor' }).click();
  await saveShift({
    score: 4,
    ships: [{
      id: 0, x: 512, y: 334, angle: 0, speed: 40, size: 1,
      cargoType: 0, cargo: 2, state: 'unloading', path: [],
      dockIndex: 0, targetDockIndex: null, unloadTime: 0.1, entered: true,
    }],
  });
  await page.reload();
  await page.getByRole('button', { name: /Continue shift/ }).click();
  await expect(page.locator('#score')).toHaveText('5', { timeout: 5000 });
  await expect(gameStatus).toHaveText('5 cargoes delivered.');

  // Rapid shore bounces coalesce within the throttle window.
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.getByRole('button', { name: 'Back to harbor' }).click();
  await saveShift({
    score: 2,
    ships: [
      {
        id: 0, x: 614, y: 310, angle: Math.PI, speed: 80, size: 0,
        cargoType: 0, cargo: 1, state: 'sailing', path: [],
        dockIndex: null, targetDockIndex: null, unloadTime: 0, entered: true,
      },
      {
        id: 1, x: 616, y: 355, angle: Math.PI, speed: 80, size: 0,
        cargoType: 0, cargo: 1, state: 'sailing', path: [],
        dockIndex: null, targetDockIndex: null, unloadTime: 0, entered: true,
      },
    ],
  });
  await page.reload();
  await page.evaluate(() => {
    const win = window as unknown as { __statusLog?: string[] };
    win.__statusLog = [];
    const region = document.querySelector('#game-screen [role="status"]')!;
    new MutationObserver(() => {
      const text = region.textContent?.trim();
      if (text) win.__statusLog!.push(text);
    }).observe(region, { childList: true, characterData: true, subtree: true });
  });
  await page.getByRole('button', { name: /Continue shift/ }).click();
  await expect(gameStatus).toHaveText('The boat bounced off the shore. Draw a new route.', { timeout: 5000 });
  const bounceAnnouncements = await page.evaluate(() => {
    const win = window as unknown as { __statusLog?: string[] };
    return (win.__statusLog ?? []).filter(text => text.includes('bounced off the shore'));
  });
  expect(bounceAnnouncements).toHaveLength(1);
});

test('collision game over announces once via alert role and clears on restart', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();
  await page.evaluate(fingerprint => {
    localStorage.setItem('harbor-auto-dock', '0');
    localStorage.setItem('harbor-master-saved-shift-v1', JSON.stringify({
      version: 1, levelFingerprint: fingerprint, shiftId: 'collision-alert-test',
      score: 3, nextId: 2, elapsed: 0, spawnIn: 0, lastWarning: 0,
      pressure: { phase: 0, phaseElapsed: 0, spawnElapsed: 0, threshold: 1 },
      activePacing: { from: 0, interval: 9999, maxSmall: 2, maxMedium: 0, maxLarge: 0 },
      ships: [
        {
          id: 0, x: 300, y: 300, angle: 0, speed: 60, size: 0,
          cargoType: 0, cargo: 1, state: 'sailing', path: [],
          dockIndex: null, targetDockIndex: null, unloadTime: 0, entered: true,
        },
        {
          id: 1, x: 315, y: 300, angle: Math.PI, speed: 60, size: 0,
          cargoType: 0, cargo: 1, state: 'sailing', path: [],
          dockIndex: null, targetDockIndex: null, unloadTime: 0, entered: true,
        },
      ],
    }));
  }, fingerprintLevel(syntheticLevel));
  await page.reload();
  await page.getByRole('button', { name: /Continue shift/ }).click();

  await expect(page.getByRole('heading', { name: 'Oh ship!' })).toBeVisible({ timeout: 5000 });
  const gameStatus = page.locator('#game-screen [role="status"]');
  const gameAlert = page.locator('#game-screen [role="alert"]');
  await expect(gameAlert).toHaveText('Oh ship! The boats collided. You delivered 3 cargoes. Best shift: 3.');
  await expect(gameStatus).not.toContainText('Collision! Try again?');

  await page.getByRole('button', { name: 'Play again' }).click();
  await expect(gameAlert).toHaveText('');
  await expect(gameStatus).toHaveText('Draw a route from each boat to a matching dock.');
});
