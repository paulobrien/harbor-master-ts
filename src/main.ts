import { hydrateAssetBundle, importIpaWithBundle, type GameAssets, type StoredAssetBundle } from './importer';
import { deleteStoredBundle, readStoredAssets, storeAssetBundle } from './asset-store';
import { fetchBundledGame } from './bundled';
import { createGame, saveLevelForAssets, type GameController } from './game';
import { readShiftSave, writeShiftSave, clearShiftSave, type ShiftSave } from './shift-save';
import { readShiftStats, ShiftRecorder, type ShiftStats } from './stats';

const $ = <T extends HTMLElement>(selector: string): T => {
  const element = document.querySelector<T>(selector);
  if (!element) throw new Error(`Missing UI: ${selector}`);
  return element;
};
const welcome = $<HTMLElement>('#welcome');
const screen = $<HTMLElement>('#game-screen');
const input = $<HTMLInputElement>('#file-input');
const status = $<HTMLElement>('#status');
const choose = $<HTMLButtonElement>('#choose-label');
const play = $<HTMLButtonElement>('#play');
const continueShift = $<HTMLButtonElement>('#continue-shift');
const install = $<HTMLButtonElement>('#install');
const change = $<HTMLButtonElement>('#change-file');
const score = $<HTMLElement>('#score');
const gameStatus = $<HTMLElement>('#game-status');
const canvas = $<HTMLCanvasElement>('#canvas');
const overlay = $<HTMLDialogElement>('#overlay');
const overlayTitle = $<HTMLElement>('#overlay-title');
const overlayText = $<HTMLElement>('#overlay-text');
const resumeButton = $<HTMLButtonElement>('#resume');
const restartButton = $<HTMLButtonElement>('#restart');
const muteButton = $<HTMLButtonElement>('#mute');
const effectsButton = $<HTMLButtonElement>('#effects');
const fullscreenButton = $<HTMLButtonElement>('#fullscreen');
const fastForwardButton = $<HTMLButtonElement>('#fast-forward');
const pauseButton = $<HTMLButtonElement>('#pause');
const settings = $<HTMLDialogElement>('#settings');
const welcomeSettings = $<HTMLButtonElement>('#welcome-settings');
const musicSlider = $<HTMLInputElement>('#music-volume');
const effectsSlider = $<HTMLInputElement>('#effects-volume');
const autoDocking = $<HTMLInputElement>('#auto-docking');
// Accessing localStorage itself can throw, not just its methods. Keep the
// game usable and let persistence helpers report failed writes accurately.
function storageUnavailable() {
  document.querySelectorAll<HTMLElement>('[data-storage-warning]').forEach(element => { element.hidden = false; });
}
const localStore: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = {
  getItem(key) { try { return window.localStorage.getItem(key); } catch (error) { storageUnavailable(); throw error; } },
  setItem(key, value) { try { window.localStorage.setItem(key, value); } catch (error) { storageUnavailable(); throw error; } },
  removeItem(key) { try { window.localStorage.removeItem(key); } catch (error) { storageUnavailable(); throw error; } },
};
function readPreference(key: string): string | null {
  try { return localStore.getItem(key); } catch { return null; }
}
function writePreference(key: string, value: string): void {
  try { localStore.setItem(key, value); } catch { /* The current setting still works for this visit. */ }
}
let assets: GameAssets | undefined;
let controller: GameController | undefined;
let soundtrack: HTMLAudioElement | undefined;
let soundtrackUrl: string | undefined;
let muted = readPreference('harbor-muted') === '1';
let effectsMuted = readPreference('harbor-effects-muted') === '1';
function savedVolume(key: string, fallback: number): number {
  const value = readPreference(key);
  if (value === null) return fallback;
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.min(1, number)) : fallback;
}
let musicVolume = savedVolume('harbor-music-volume', .55);
let effectsVolume = savedVolume('harbor-effects-volume', .65);
let autoDockEnabled = readPreference('harbor-auto-dock') !== '0';
let fastForwardEnabled = false;
function setToggleState(
  button: HTMLButtonElement,
  pressed: boolean,
  options?: { glyph?: string; title?: string },
) {
  button.setAttribute('aria-pressed', String(pressed));
  if (options?.title !== undefined) button.title = options.title;
  if (options?.glyph !== undefined) {
    const glyph = button.querySelector<HTMLElement>('[aria-hidden="true"]');
    if (glyph) glyph.textContent = options.glyph;
    else button.textContent = options.glyph;
  }
}
function setFastForward(enabled: boolean) {
  fastForwardEnabled = enabled;
  setToggleState(fastForwardButton, enabled);
  controller?.setFastForward(enabled);
}
let shiftRecorder = new ShiftRecorder(localStore);
let currentShiftId = '';
let savedShift: ShiftSave | null = null;
let saveProblem = false;
const newShiftId = () => typeof crypto.randomUUID === 'function'
  ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
function refreshContinue() {
  if (!assets) { savedShift = null; continueShift.hidden = true; return; }
  try {
    const found = readShiftSave(saveLevelForAssets(assets.levelText), localStore);
    savedShift = found?.pressure && found.activePacing ? found : null;
  } catch { savedShift = null; }
  continueShift.hidden = !savedShift;
  play.textContent = savedShift ? 'Start a new shift' : 'Play Treasure Island';
  play.classList.toggle('button-primary', !savedShift);
  play.classList.toggle('button-outline', !!savedShift);
}
function persistActiveShift(): boolean {
  if (!controller || !assets || ended || !currentShiftId) return false;
  const snapshot = controller.snapshot(currentShiftId);
  const saved = snapshot !== null && writeShiftSave(snapshot, saveLevelForAssets(assets.levelText), localStore);
  saveProblem = !saved;
  return saved;
}
let isPaused = false;
let ended = false;
let installPrompt: (Event & { prompt(): Promise<void>; userChoice: Promise<{ outcome: string }> }) | undefined;

function setStatus(text: string) { status.textContent = text; }
const STATUS_THROTTLE_MS = 750;
function createLiveAnnouncer(statusRegion: HTMLElement, throttleMs = STATUS_THROTTLE_MS) {
  let lastStatus = '';
  let lastStatusAt = -Infinity;
  let pendingStatus = '';
  let pendingMilestone = '';
  let throttleTimer = 0;
  let statusFrame = 0;

  function writeStatus(text: string) {
    if (statusFrame) cancelAnimationFrame(statusFrame);
    statusFrame = 0;
    if (statusRegion.textContent === text) {
      statusRegion.textContent = '';
      statusFrame = requestAnimationFrame(() => {
        statusFrame = 0;
        statusRegion.textContent = text;
      });
    } else {
      statusRegion.textContent = text;
    }
  }

  function flushPending() {
    throttleTimer = 0;
    const message = pendingMilestone && pendingStatus
      ? `${pendingMilestone} ${pendingStatus}`
      : (pendingMilestone || pendingStatus);
    pendingMilestone = '';
    pendingStatus = '';
    if (!message) return;
    lastStatus = message;
    lastStatusAt = performance.now();
    writeStatus(message);
  }

  function scheduleFlush(delay: number) {
    if (throttleTimer) return;
    throttleTimer = window.setTimeout(flushPending, Math.max(0, delay));
  }

  function status(message: string, milestone = false) {
    const text = message.trim();
    if (!text) return;
    const now = performance.now();
    const elapsed = now - lastStatusAt;
    if (elapsed >= throttleMs && !throttleTimer) {
      lastStatus = text;
      lastStatusAt = now;
      writeStatus(text);
      return;
    }
    if (!milestone && text === lastStatus && !pendingStatus && !pendingMilestone) return;
    if (milestone) pendingMilestone = text;
    else pendingStatus = text;
    scheduleFlush(throttleMs - elapsed);
  }

  function clear() {
    if (throttleTimer) { clearTimeout(throttleTimer); throttleTimer = 0; }
    if (statusFrame) { cancelAnimationFrame(statusFrame); statusFrame = 0; }
    lastStatus = '';
    lastStatusAt = -Infinity;
    pendingStatus = '';
    pendingMilestone = '';
    statusRegion.textContent = '';
  }

  return { status, clear };
}
const announcer = createLiveAnnouncer(gameStatus);
function showStats(stats: ShiftStats = readShiftStats(localStore)) {
  $<HTMLElement>('#shift-stats').hidden = stats.shifts === 0;
  $<HTMLElement>('#best-shift').textContent = String(stats.best);
  $<HTMLElement>('#avg-shift').textContent = String(stats.shifts ? Math.floor(stats.totalCargo / stats.shifts) : 0);
  $<HTMLElement>('#shifts-worked').textContent = String(stats.shifts);
  $<HTMLElement>('#total-cargo').textContent = String(stats.totalCargo);
}
showStats();
let uiLoadId = 0;
let committedLoadId = 0;
let pendingStorageWrite: Promise<void> = Promise.resolve();
const STORAGE_WARNING = 'Ready to play! This device could not save the game files. You may need to add them again next time.';

function setLoadControlsDisabled(disabled: boolean) {
  choose.disabled = disabled;
  change.disabled = disabled;
  input.disabled = disabled;
  play.disabled = disabled;
  continueShift.disabled = disabled;
}

function publishReadyAssets(loaded: GameAssets): number {
  assets = loaded;
  committedLoadId += 1;
  setStatus('Your game is ready. Let’s set sail!');
  choose.hidden = true;
  play.hidden = false;
  change.hidden = false;
  refreshContinue();
  return committedLoadId;
}

function persistBundleInBackground(
  bundle: StoredAssetBundle,
  sourceArchive: File | undefined,
  loadId: number,
  commitId: number,
): void {
  pendingStorageWrite = pendingStorageWrite.then(async () => {
    if (commitId !== committedLoadId) return;
    try {
      await storeAssetBundle(bundle, sourceArchive);
    } catch {
      if (loadId === uiLoadId && commitId === committedLoadId) {
        setStatus(STORAGE_WARNING);
      }
    }
  });
}

function syncMute() {
  setToggleState(muteButton, muted, {
    glyph: muted ? '♪̸' : '♫',
    title: muted ? 'Unmute music' : 'Mute music',
  });
  if (soundtrack) soundtrack.muted = muted;
}
syncMute();

async function loadStoredBundle(bundle: StoredAssetBundle): Promise<'loaded' | 'failed' | 'superseded'> {
  const loadId = ++uiLoadId;
  setStatus('Getting the harbor ready…');
  setLoadControlsDisabled(true);
  try {
    const loaded = await hydrateAssetBundle(bundle);
    saveLevelForAssets(loaded.levelText);
    if (loadId !== uiLoadId) return 'superseded';
    publishReadyAssets(loaded);
    return 'loaded';
  } catch {
    await deleteStoredBundle().catch(() => {});
    return loadId !== uiLoadId ? 'superseded' : 'failed';
  } finally {
    if (loadId === uiLoadId) {
      setLoadControlsDisabled(false);
    }
  }
}

async function load(file: File, shouldStore: boolean, storeSource = shouldStore): Promise<boolean> {
  const loadId = ++uiLoadId;
  setStatus('Getting the harbor ready…');
  setLoadControlsDisabled(true);
  try {
    const { assets: loaded, bundle } = await importIpaWithBundle(file);
    // Validate the level before replacing a playable game in memory or storage.
    saveLevelForAssets(loaded.levelText);
    if (loadId !== uiLoadId) return false;
    const commitId = publishReadyAssets(loaded);
    if (shouldStore) {
      persistBundleInBackground(bundle, storeSource ? file : undefined, loadId, commitId);
    }
    return true;
  } catch (error) {
    if (loadId !== uiLoadId) return false;
    const message = error instanceof Error ? error.message : 'Could not read this file. Please try the Harbor Master HD IPA.';
    if (assets) {
      choose.hidden = true;
      change.hidden = false;
      play.hidden = false;
      refreshContinue();
      setStatus(`${message} Your previous game is still available.`);
    } else {
      savedShift = null;
      continueShift.hidden = true;
      choose.hidden = false;
      change.hidden = true;
      play.hidden = true;
      setStatus(message);
    }
    return false;
  } finally {
    if (loadId === uiLoadId) {
      setLoadControlsDisabled(false);
      input.value = '';
    }
  }
}
function closeOverlay() {
  if (overlay.open) overlay.close();
}
function focusOverlayAction() {
  (ended ? restartButton : resumeButton).focus();
}
function focusWelcomeAction() {
  [continueShift, play, choose, welcomeSettings].find(button => !button.hidden)?.focus();
}
function resumeGame() {
  if (!controller || ended) return;
  closeOverlay();
  isPaused = false;
  setToggleState(pauseButton, false);
  controller.resume();
  void soundtrack?.play().catch(() => {});
  pauseButton.focus();
}
function showPause(title: string, text: string, gameOver = false) {
  // The focused modal supplies the announcement while the game screen is inert.
  announcer.clear();
  isPaused = !gameOver;
  ended = gameOver;
  setToggleState(pauseButton, !gameOver);
  controller?.pause();
  if (!gameOver) persistActiveShift();
  soundtrack?.pause();
  overlayTitle.textContent = title;
  overlayText.textContent = text + (!gameOver && saveProblem ? ' This shift could not be saved on this device.' : '');
  resumeButton.hidden = gameOver;
  restartButton.hidden = !gameOver;
  if (!overlay.open) overlay.showModal();
  focusOverlayAction();
}
function begin(restoreShift: ShiftSave | null = null) {
  if (!assets) return;
  setFastForward(false);
  setToggleState(pauseButton, false);
  currentShiftId = restoreShift?.shiftId || newShiftId();
  saveProblem = false;
  welcome.hidden = true;
  screen.hidden = false;
  closeOverlay();
  controller?.destroy();
  soundtrack?.pause();
  soundtrack?.remove();
  if (soundtrackUrl) URL.revokeObjectURL(soundtrackUrl);
  soundtrackUrl = URL.createObjectURL(assets.music);
  soundtrack = new Audio(soundtrackUrl);
  soundtrack.id = 'soundtrack';
  soundtrack.hidden = true;
  document.body.append(soundtrack);
  soundtrack.loop = true;
  soundtrack.volume = musicVolume;
  syncMute();
  void soundtrack.play().catch(() => { /* A later tap may be needed on some browsers. */ });
  shiftRecorder = new ShiftRecorder(localStore, currentShiftId);
  announcer.clear();
  let lastScore = 0;
  let restoringShift = !!restoreShift;
  controller = createGame(canvas, assets, {
    onScore: n => {
      score.textContent = String(n);
      const isMilestone = n === 1 || (n > 0 && n % 5 === 0);
      if (!restoringShift && n > lastScore && isMilestone) {
        announcer.status(`${n} cargo${n === 1 ? '' : 'es'} delivered.`, true);
      }
      lastScore = n;
    },
    onStatus: message => {
      if (message === 'Collision! Try again?') return;
      announcer.status(message);
    },
    onGameOver: n => {
      clearShiftSave(localStore);
      savedShift = null;
      const stats = shiftRecorder.complete(n);
      showStats(stats);
      const summary = `The boats collided. You delivered ${n} cargo${n === 1 ? '' : 'es'}. Best shift: ${stats.best}.`;
      showPause('Oh ship!', summary, true);
    },
  });
  if (restoreShift && !controller.restore(restoreShift)) {
    announcer.clear();
    controller.destroy(); controller = undefined;
    soundtrack.pause(); soundtrack.remove(); soundtrack = undefined;
    if (soundtrackUrl) URL.revokeObjectURL(soundtrackUrl);
    soundtrackUrl = undefined;
    screen.hidden = true; welcome.hidden = false;
    setStatus('The saved shift could not be restored. You can start a new shift.');
    refreshContinue();
    focusWelcomeAction();
    return;
  }
  restoringShift = false;
  isPaused = false;
  ended = false;
  controller.setEffectsVolume(effectsMuted ? 0 : effectsVolume);
  controller.setAutoDock(autoDockEnabled);
  controller.start();
  screen.focus();
}
input.addEventListener('change', () => { const file = input.files?.[0]; if (file) void load(file, true); });
choose.addEventListener('click', () => input.click());
change.addEventListener('click', () => input.click());
play.addEventListener('click', () => {
  if (savedShift && !window.confirm('Start a new shift? Your saved shift will be replaced.')) return;
  clearShiftSave(localStore); savedShift = null;
  begin();
});
continueShift.addEventListener('click', () => { if (savedShift) begin(savedShift); });
pauseButton.addEventListener('click', () => showPause('Paused', 'The harbor can wait a moment.'));
overlay.addEventListener('cancel', event => {
  event.preventDefault();
  if (!ended) resumeGame();
});
resumeButton.addEventListener('click', resumeGame);
restartButton.addEventListener('click', () => {
  closeOverlay();
  isPaused = false;
  ended = false;
  setToggleState(pauseButton, false);
  announcer.clear();
  clearShiftSave(localStore); savedShift = null; currentShiftId = newShiftId();
  shiftRecorder = new ShiftRecorder(localStore, currentShiftId);
  controller?.restart();
  setFastForward(false);
  void soundtrack?.play().catch(() => {});
  pauseButton.focus();
});
fastForwardButton.addEventListener('click', () => setFastForward(!fastForwardEnabled));
$<HTMLButtonElement>('#home').addEventListener('click', () => {
  closeOverlay();
  if (controller && !ended) { controller.pause(); persistActiveShift(); }
  announcer.clear();
  controller?.destroy(); controller = undefined;
  isPaused = false;
  setToggleState(pauseButton, false);
  soundtrack?.pause();
  soundtrack?.remove();
  soundtrack = undefined;
  if (soundtrackUrl) URL.revokeObjectURL(soundtrackUrl);
  soundtrackUrl = undefined;
  screen.hidden = true; welcome.hidden = false;
  refreshContinue();
  if (saveProblem) setStatus('Your shift could not be saved on this device.');
  focusWelcomeAction();
});
muteButton.addEventListener('click', () => {
  muted = !muted; writePreference('harbor-muted', muted ? '1' : '0'); syncMute();
  if (!muted && !isPaused && !ended) void soundtrack?.play().catch(() => {});
});
function syncEffects() {
  setToggleState(effectsButton, effectsMuted, {
    glyph: effectsMuted ? '◖×' : '◖))',
    title: effectsMuted ? 'Unmute sound effects' : 'Mute sound effects',
  });
  controller?.setEffectsVolume(effectsMuted ? 0 : effectsVolume);
}
effectsButton.addEventListener('click', () => { effectsMuted = !effectsMuted; writePreference('harbor-effects-muted', effectsMuted ? '1' : '0'); syncEffects(); });
syncEffects();
function showSettings() {
  if (controller && !isPaused && !ended) showPause('Paused', 'The harbor can wait a moment.');
  if (!settings.open) settings.showModal();
}
settings.addEventListener('close', () => {
  if (overlay.open) focusOverlayAction();
});
function syncVolumes() {
  musicSlider.value = String(Math.round(musicVolume * 100));
  effectsSlider.value = String(Math.round(effectsVolume * 100));
  $<HTMLOutputElement>('#music-value').value = `${musicSlider.value}%`;
  $<HTMLOutputElement>('#effects-value').value = `${effectsSlider.value}%`;
  if (soundtrack) soundtrack.volume = musicVolume;
  controller?.setEffectsVolume(effectsMuted ? 0 : effectsVolume);
}
musicSlider.addEventListener('input', () => {
  musicVolume = Math.max(0, Math.min(100, Number(musicSlider.value))) / 100;
  writePreference('harbor-music-volume', String(musicVolume));
  syncVolumes();
});
effectsSlider.addEventListener('input', () => {
  effectsVolume = Math.max(0, Math.min(100, Number(effectsSlider.value))) / 100;
  writePreference('harbor-effects-volume', String(effectsVolume));
  syncVolumes();
});
autoDocking.checked = autoDockEnabled;
autoDocking.addEventListener('change', () => {
  autoDockEnabled = autoDocking.checked;
  writePreference('harbor-auto-dock', autoDockEnabled ? '1' : '0');
  controller?.setAutoDock(autoDockEnabled);
});
welcomeSettings.addEventListener('click', showSettings);
$<HTMLButtonElement>('#game-settings').addEventListener('click', showSettings);
syncVolumes();
function syncFullscreen() {
  const active = Boolean(document.fullscreenElement);
  setToggleState(fullscreenButton, active, {
    title: active ? 'Exit fullscreen' : 'Fullscreen',
  });
}
document.addEventListener('fullscreenchange', syncFullscreen);
syncFullscreen();
fullscreenButton.addEventListener('click', async () => {
  try { if (document.fullscreenElement) await document.exitFullscreen(); else await document.documentElement.requestFullscreen(); }
  catch { /* Fullscreen support varies; installed apps request fullscreen via manifest. */ }
  finally { syncFullscreen(); }
});
// Keep a recent state if the operating system closes the tablet app unexpectedly.
window.setInterval(() => { if (controller && !isPaused && !ended) persistActiveShift(); }, 5000);
window.addEventListener('pagehide', () => { if (controller && !ended) { controller.pause(); persistActiveShift(); } });
document.addEventListener('visibilitychange', () => {
  if (document.hidden && controller && !isPaused && !ended) showPause('Paused', 'Welcome back when you’re ready.');
});
window.addEventListener('beforeinstallprompt', event => {
  event.preventDefault();
  installPrompt = event as typeof installPrompt;
  install.hidden = false;
});
install.addEventListener('click', async () => {
  if (!installPrompt) return;
  await installPrompt.prompt();
  await installPrompt.userChoice;
  installPrompt = undefined; install.hidden = true;
});
window.addEventListener('appinstalled', () => { install.hidden = true; installPrompt = undefined; });
if ('serviceWorker' in navigator) window.addEventListener('load', () => { void navigator.serviceWorker.register('./sw.js').catch(() => {}); });
async function prepareGame(): Promise<void> {
  let expectedLoadId = uiLoadId;
  choose.hidden = true;
  setStatus('Getting the harbor ready…');
  try {
    const stored = await readStoredAssets().catch(() => undefined);
    if (uiLoadId !== expectedLoadId) return;
    if (stored?.bundle) {
      const result = await loadStoredBundle(stored.bundle);
      if (result === 'loaded' || result === 'superseded') return;
      expectedLoadId = uiLoadId;
    }
    if (stored?.source) {
      if (await load(stored.source, true, false)) return;
      if (uiLoadId !== expectedLoadId + 1) return;
      expectedLoadId = uiLoadId;
    }
    const bundle = await fetchBundledGame();
    if (uiLoadId !== expectedLoadId) return;
    await load(bundle, true, true);
  } catch {
    if (assets) return;
    choose.hidden = false;
    setStatus('Game files could not be loaded. Add your game files, or reconnect and try again.');
  }
}
void prepareGame();
