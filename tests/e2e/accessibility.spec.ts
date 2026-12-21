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

  // Enable High-contrast canvas cues from the game toolbar settings button.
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
