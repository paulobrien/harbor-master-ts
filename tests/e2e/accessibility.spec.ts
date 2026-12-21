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
  await expect(page.getByRole('region', { name: 'Treasure Island statistics' })).toBeVisible();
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
  await page.getByRole('button', { name: 'Mute music' }).click();
  await page.getByRole('button', { name: 'Mute sound effects' }).click();
  await page.getByRole('button', { name: 'Fast forward' }).click();
  await expectReadableText(page);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Paused' })).toBeVisible();
  await expectReadableText(page);
});

test('toolbar toggles expose aria-pressed, hide decorative glyphs, and stay synchronized', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');
  await expect(page.getByRole('region', { name: 'Treasure Island statistics' })).toHaveCount(0);
  await page.getByRole('button', { name: /Play Treasure Island/ }).click();

  const mute = page.getByRole('button', { name: 'Mute music' });
  const effects = page.getByRole('button', { name: 'Mute sound effects' });
  const fullscreen = page.getByRole('button', { name: 'Toggle fullscreen' });
  const fastForward = page.getByRole('button', { name: 'Fast forward' });
  const pause = page.getByRole('button', { name: 'Pause', exact: true });

  for (const toggle of [mute, effects, fullscreen, fastForward, pause]) {
    await expect(toggle).toHaveAttribute('aria-pressed', 'false');
    await expect(toggle.locator('[aria-hidden="true"]')).toHaveCount(1);
  }
  await expect(mute.locator('span[aria-hidden="true"]')).toHaveText('♫');
  await expect(effects.locator('span[aria-hidden="true"]')).toHaveText('◖))');
  await expect(fullscreen.locator('span[aria-hidden="true"]')).toHaveText('⛶');
  await expect(pause.locator('span[aria-hidden="true"]')).toHaveText('Ⅱ');

  await mute.click();
  await expect(mute).toHaveAttribute('aria-pressed', 'true');
  await expect(mute).toHaveAttribute('aria-label', 'Mute music');
  await expect(mute.locator('span[aria-hidden="true"]')).toHaveText('♪̸');
  await mute.click();
  await expect(mute).toHaveAttribute('aria-pressed', 'false');
  await expect(mute.locator('span[aria-hidden="true"]')).toHaveText('♫');

  await effects.click();
  await expect(effects).toHaveAttribute('aria-pressed', 'true');
  await expect(effects).toHaveAttribute('aria-label', 'Mute sound effects');
  await expect(effects.locator('span[aria-hidden="true"]')).toHaveText('◖×');
  await effects.click();
  await expect(effects).toHaveAttribute('aria-pressed', 'false');
  await expect(effects.locator('span[aria-hidden="true"]')).toHaveText('◖))');

  await page.evaluate(() => {
    let active: Element | null = null;
    Object.defineProperty(document, 'fullscreenElement', {
      configurable: true,
      get: () => active,
    });
    document.documentElement.requestFullscreen = async () => {
      active = document.documentElement;
      document.dispatchEvent(new Event('fullscreenchange'));
    };
    document.exitFullscreen = async () => {
      active = null;
      document.dispatchEvent(new Event('fullscreenchange'));
    };
  });
  await fullscreen.click();
  await expect(fullscreen).toHaveAttribute('aria-pressed', 'true');
  await expect(fullscreen).toHaveAttribute('aria-label', 'Toggle fullscreen');
  await expectReadableText(page);
  await page.evaluate(() => {
    void document.exitFullscreen();
  });
  await expect(fullscreen).toHaveAttribute('aria-pressed', 'false');

  await pause.click();
  // The modal makes the toolbar inert until play resumes.
  const pausedControl = page.locator('#pause');
  await expect(pausedControl).toHaveAttribute('aria-pressed', 'true');
  await expect(pausedControl).toHaveAttribute('aria-label', 'Pause');
  await page.getByRole('button', { name: 'Resume' }).click();
  await expect(pause).toHaveAttribute('aria-pressed', 'false');

  await pause.click();
  await expect(pausedControl).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Back to harbor' }).click();
  await expect(pausedControl).toHaveAttribute('aria-pressed', 'false');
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

test('pause overlay scrolls vertically at 320x256 without horizontal overflow', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.setViewportSize({ width: 320, height: 256 });
  await page.goto('/');
  await page.getByRole('button', { name: /Play Treasure Island/ }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();

  const overlay = page.locator('#overlay');
  await expect(overlay).toBeVisible();
  const title = page.getByRole('heading', { name: 'Paused' });
  await expect(title).toBeVisible();

  const initialMetrics = await overlay.evaluate(element => {
    const titleRect = document.querySelector('#overlay-title')!.getBoundingClientRect();
    const overlayRect = element.getBoundingClientRect();
    return {
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
      titleTop: titleRect.top,
      overlayTop: overlayRect.top,
    };
  });
  expect(initialMetrics.scrollHeight).toBeGreaterThan(initialMetrics.clientHeight);
  expect(initialMetrics.docScrollWidth).toBeLessThanOrEqual(initialMetrics.docClientWidth);
  expect(initialMetrics.titleTop).toBeGreaterThanOrEqual(initialMetrics.overlayTop - 1);

  const home = page.getByRole('button', { name: 'Back to harbor' });
  await home.focus();
  await home.scrollIntoViewIfNeeded();
  await expect(home).toBeFocused();

  const homeMetrics = await overlay.evaluate(element => {
    const homeRect = document.querySelector('#home')!.getBoundingClientRect();
    const overlayRect = element.getBoundingClientRect();
    return {
      scrollTop: element.scrollTop,
      homeTop: homeRect.top,
      homeBottom: homeRect.bottom,
      overlayTop: overlayRect.top,
      overlayBottom: overlayRect.bottom,
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
    };
  });
  expect(homeMetrics.scrollTop).toBeGreaterThan(0);
  expect(homeMetrics.homeTop).toBeGreaterThanOrEqual(homeMetrics.overlayTop - 1);
  expect(homeMetrics.homeBottom).toBeLessThanOrEqual(homeMetrics.overlayBottom + 1);
  expect(homeMetrics.docScrollWidth).toBeLessThanOrEqual(homeMetrics.docClientWidth);

  await home.click();
  await expect(page.getByRole('button', { name: /Play Treasure Island|Continue shift/ })).toBeVisible();
});

test('game hint expands without clipping under WCAG 1.4.12 text-spacing overrides', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.setViewportSize({ width: 320, height: 640 });
  await page.goto('/');
  await page.getByRole('button', { name: /Play Treasure Island/ }).click();

  await page.addStyleTag({
    content: `
      * {
        line-height: 1.5 !important;
        letter-spacing: 0.12em !important;
        word-spacing: 0.16em !important;
      }
      p {
        margin-bottom: 2em !important;
      }
    `,
  });

  const hint = page.locator('.game-hint');
  await expect(hint).toBeVisible();
  await expect(hint).toContainText('Draw a route from a boat to a matching dock');

  const metrics = await hint.evaluate(element => {
    const hintRect = element.getBoundingClientRect();
    const spanRect = element.querySelector('span')!.getBoundingClientRect();
    return {
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
      hintTop: hintRect.top,
      hintBottom: hintRect.bottom,
      spanTop: spanRect.top,
      spanBottom: spanRect.bottom,
      viewportHeight: window.innerHeight,
      docScrollWidth: document.documentElement.scrollWidth,
      docClientWidth: document.documentElement.clientWidth,
    };
  });
  expect(metrics.scrollHeight).toBeLessThanOrEqual(metrics.clientHeight);
  expect(metrics.spanTop).toBeGreaterThanOrEqual(metrics.hintTop - 1);
  expect(metrics.spanBottom).toBeLessThanOrEqual(metrics.hintBottom + 1);
  expect(metrics.hintBottom).toBeLessThanOrEqual(metrics.viewportHeight + 1);
  expect(metrics.docScrollWidth).toBeLessThanOrEqual(metrics.docClientWidth);
});

test('web app manifest allows any display orientation', async ({ request }) => {
  const response = await request.get('/manifest.webmanifest');
  expect(response.ok()).toBe(true);
  const manifest = await response.json();
  expect(manifest.orientation).toBe('any');
});

test('pause overlay is a modal dialog that traps focus and restores it across Escape, settings, and home', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');
  await page.getByRole('button', { name: /Play Treasure Island/ }).click();
  await expect(page.locator('#game-screen')).toBeFocused();

  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  await pause.click();

  const dialog = page.getByRole('dialog', { name: 'Paused' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAccessibleDescription('The harbor can wait a moment.');

  const resume = dialog.getByRole('button', { name: 'Resume' });
  const home = dialog.getByRole('button', { name: 'Back to harbor' });
  await expect(resume).toBeFocused();

  await page.keyboard.press('Tab');
  await expect(home).toBeFocused();
  // Native modal <dialog> makes the rest of the page inert: further Tab presses
  // may pass through browser chrome (document.body) before wrapping back into
  // #overlay, and must never land on .game-bar controls.
  const visitedIds = new Set<string>();
  for (let step = 0; step < 8; step++) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => {
      const active = document.activeElement;
      if (!active || active === document.body) return { inOverlay: true, id: '' };
      return { inOverlay: Boolean(active.closest('#overlay')), id: active.id };
    });
    expect(focused.inOverlay, `Focus escaped #overlay to #${focused.id}`).toBe(true);
    if (focused.id) visitedIds.add(focused.id);
  }
  expect(visitedIds).toEqual(new Set(['resume', 'home']));

  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(pause).toBeFocused();
  await expect(pause).toHaveAttribute('aria-pressed', 'false');

  await page.getByRole('button', { name: 'Settings' }).click();
  const settingsDialog = page.getByRole('dialog', { name: 'Settings' });
  await expect(settingsDialog).toBeVisible();
  await settingsDialog.getByRole('button', { name: 'Done' }).click();
  await expect(settingsDialog).toBeHidden();
  await expect(dialog).toBeVisible();
  await expect(resume).toBeFocused();

  await home.click();
  await expect(dialog).toBeHidden();
  const continueShift = page.getByRole('button', { name: /Continue shift/ });
  await expect(continueShift).toBeVisible();
  await expect(continueShift).toBeFocused();
});

test('game-over overlay is a modal dialog that focuses Play again and ignores Escape', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();
  await page.evaluate(fingerprint => {
    localStorage.setItem('harbor-master-saved-shift-v1', JSON.stringify({
      version: 1, levelFingerprint: fingerprint, shiftId: 'collision-a11y',
      score: 3, nextId: 2, elapsed: 0, spawnIn: 0, lastWarning: 0,
      pressure: { phase: 0, phaseElapsed: 0, spawnElapsed: 0, threshold: 1 },
      activePacing: { from: 0, interval: 9999, maxSmall: 2, maxMedium: 0, maxLarge: 0 },
      ships: [
        { id: 0, x: 400, y: 334, angle: 0, speed: 60, size: 0,
          cargoType: 0, cargo: 1, state: 'sailing', path: [], dockIndex: null,
          targetDockIndex: null, unloadTime: 0, entered: true },
        { id: 1, x: 410, y: 334, angle: Math.PI, speed: 60, size: 0,
          cargoType: 0, cargo: 1, state: 'sailing', path: [], dockIndex: null,
          targetDockIndex: null, unloadTime: 0, entered: true },
      ],
    }));
  }, fingerprintLevel(syntheticLevel));
  await page.reload();
  await page.getByRole('button', { name: /Continue shift/ }).click();

  const dialog = page.getByRole('dialog', { name: 'Oh ship!' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAccessibleDescription('The boats collided. You delivered 3 cargoes. Best shift: 3.');
  await expect(page.locator('#game-status')).toHaveText('');

  const restart = dialog.getByRole('button', { name: 'Play again' });
  const home = dialog.getByRole('button', { name: 'Back to harbor' });
  await expect(restart).toBeFocused();

  await page.keyboard.press('Escape');
  await expect(dialog).toBeVisible();
  await expect(restart).toBeFocused();

  await page.keyboard.press('Tab');
  await expect(home).toBeFocused();
  const visitedIds = new Set<string>();
  for (let step = 0; step < 8; step++) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => {
      const active = document.activeElement;
      if (!active || active === document.body) return { inOverlay: true, id: '' };
      return { inOverlay: Boolean(active.closest('#overlay')), id: active.id };
    });
    expect(focused.inOverlay, `Focus escaped #overlay to #${focused.id}`).toBe(true);
    if (focused.id) visitedIds.add(focused.id);
  }
  expect(visitedIds).toEqual(new Set(['restart', 'home']));

  await restart.click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeFocused();
  await expect(page.getByRole('status')).toHaveText('Draw a route from each boat to a matching dock.');
});

test('game screen announces instructions in a visually hidden status and clears it on exit', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();

  const gameStatus = page.locator('#game-screen [role="status"]');
  await expect(gameStatus).toHaveCount(1);
  await expect(gameStatus).toHaveAttribute('aria-atomic', 'true');
  await expect(gameStatus).toHaveText('');

  await page.getByRole('button', { name: /Play Treasure Island/ }).click();
  await expect(gameStatus).toHaveText('Draw a route from each boat to a matching dock.');
  const box = await gameStatus.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeLessThanOrEqual(1);
  expect(box!.height).toBeLessThanOrEqual(1);

  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.getByRole('button', { name: 'Back to harbor' }).click();
  await expect(gameStatus).toHaveText('');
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

async function borderAndGlyphContrast(control: Locator, surface: string) {
  return control.evaluate((element, surfaceSelector) => {
    const style = getComputedStyle(element);
    const surfaceBg = getComputedStyle(document.querySelector(surfaceSelector)!).backgroundColor;
    const luminance = (color: string) => {
      const channels = color.match(/[\d.]+/g)!.slice(0, 3).map(Number).map(value => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722;
    };
    const ratio = (a: string, b: string) => {
      const l1 = luminance(a);
      const l2 = luminance(b);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    return {
      borderWidth: parseFloat(style.borderTopWidth),
      borderStyle: style.borderTopStyle,
      borderContrast: ratio(style.borderTopColor, surfaceBg),
      glyphContrast: ratio(style.color, style.backgroundColor.startsWith('rgba(0, 0, 0, 0)') ? surfaceBg : style.backgroundColor),
    };
  }, surface);
}

test('outline and toolbar icon button boundaries meet 3:1 non-text contrast', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();

  const settingsBtn = page.locator('#welcome-settings');
  const settingsMetrics = await borderAndGlyphContrast(settingsBtn, '.welcome');
  expect(settingsMetrics.borderWidth).toBeGreaterThanOrEqual(1);
  expect(settingsMetrics.borderStyle).toBe('solid');
  expect(settingsMetrics.borderContrast).toBeGreaterThanOrEqual(3);
  expect(settingsMetrics.glyphContrast).toBeGreaterThanOrEqual(4.5);

  // Check #install when shown
  await page.locator('#install').evaluate(el => { (el as HTMLElement).hidden = false; });
  const installMetrics = await borderAndGlyphContrast(page.locator('#install'), '.welcome');
  expect(installMetrics.borderContrast).toBeGreaterThanOrEqual(3);

  // Check #play when styled as .button-outline (as happens when a saved shift exists)
  await page.locator('#play').evaluate(el => { el.classList.remove('button-primary'); el.classList.add('button-outline'); });
  const playOutlineMetrics = await borderAndGlyphContrast(page.locator('#play'), '.welcome');
  expect(playOutlineMetrics.borderContrast).toBeGreaterThanOrEqual(3);

  await page.locator('#play').click();
  await expect(page.locator('#game-screen')).toBeVisible();

  const iconButtons = page.locator('.game-bar .icon-button');
  const count = await iconButtons.count();
  expect(count).toBeGreaterThan(0);
  for (let i = 0; i < count; i++) {
    const metrics = await borderAndGlyphContrast(iconButtons.nth(i), '.game-bar');
    expect(metrics.borderWidth).toBeGreaterThanOrEqual(1);
    expect(metrics.borderStyle).toBe('solid');
    expect(metrics.borderContrast).toBeGreaterThanOrEqual(3);
    expect(metrics.glyphContrast).toBeGreaterThanOrEqual(4.5);
  }

  // Check #restart (.button-outline) in the pause overlay card
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Paused' })).toBeVisible();
  const restartMetrics = await borderAndGlyphContrast(page.locator('#restart'), '.overlay-card');
  expect(restartMetrics.borderWidth).toBeGreaterThanOrEqual(1);
  expect(restartMetrics.borderContrast).toBeGreaterThanOrEqual(3);
  expect(restartMetrics.glyphContrast).toBeGreaterThanOrEqual(4.5);
});

test('high-contrast canvas cues option defaults to off, persists, and toggles canvas markings', async ({ page }) => {
  await page.route('**/game/harbor-hd-assets.zip', route => route.fulfill({
    status: 200, contentType: 'application/zip', body: syntheticGame(),
  }));
  await page.goto('/');
  await expect(page.getByRole('button', { name: /Play Treasure Island/ })).toBeVisible();

  await page.getByRole('button', { name: /Settings/ }).focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Settings' });
  await expect(dialog).toBeVisible();
  const toggle = page.getByLabel('High-contrast canvas cues');
  await expect(toggle).not.toBeChecked();
  await toggle.focus();
  await expectFocus(toggle, '.settings-dialog');
  await page.getByRole('button', { name: 'Done' }).click();

  // Seed a stationary boat with an unfinished route so the canvas frame is deterministic.
  await page.evaluate(fingerprint => {
    localStorage.setItem('harbor-auto-dock', '0');
    localStorage.setItem('harbor-master-saved-shift-v1', JSON.stringify({
      version: 1, levelFingerprint: fingerprint, shiftId: 'canvas-cues-check',
      score: 0, nextId: 1, elapsed: 0, spawnIn: 0, lastWarning: 0,
      pressure: { phase: 0, phaseElapsed: 0, spawnElapsed: 0, threshold: 0.25 },
      activePacing: { from: 0, interval: 9999, maxSmall: 1, maxMedium: 0, maxLarge: 0 },
      ships: [{ id: 0, x: 430, y: 334, angle: 0, speed: 0, size: 0,
        cargoType: 0, cargo: 1, state: 'sailing', path: [{ x: 480, y: 334 }], dockIndex: null,
        targetDockIndex: null, unloadTime: 0, entered: true }],
    }));
  }, fingerprintLevel(syntheticLevel));
  await page.reload();
  await page.getByRole('button', { name: /Continue shift/ }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const canvasDataUrl = () => page.locator('#canvas').evaluate(el => (el as HTMLCanvasElement).toDataURL());
  const defaultFrame = await canvasDataUrl();

  // Close the modal pause dialog before opening Settings from the game toolbar.
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Settings' }).click();
  await toggle.check();
  await expect(toggle).toBeChecked();
  await page.getByRole('button', { name: 'Done' }).click();
  expect(await page.evaluate(() => localStorage.getItem('harbor-canvas-cues'))).toBe('1');
  const cuesFrame = await canvasDataUrl();
  expect(cuesFrame).not.toBe(defaultFrame);

  // Confirm the setting persists across reload and disabling restores the default frame.
  await page.reload();
  await page.getByRole('button', { name: /Settings/ }).click();
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await page.getByRole('button', { name: 'Done' }).click();
  expect(await page.evaluate(() => localStorage.getItem('harbor-canvas-cues'))).toBe('0');
  await page.getByRole('button', { name: /Continue shift/ }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  expect(await canvasDataUrl()).toBe(defaultFrame);
});
