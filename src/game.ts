import type { GameAssets } from './importer';
import { nativeTouchSegment, sampleNativeCurve } from './curves';
import { chooseBoatSize, chooseSpawnCandidate } from './spawn';
import { advancePressure, initialPressure, parsePressureConfig, recordSuccessfulSpawn } from './stress';
import { fingerprintLevel, isValidShiftSave, type SaveLevel, type ShiftSave } from './shift-save';

/** A deliberately independent simulation: all original level data comes from the player's IPA. */
type Point = { x: number; y: number };
type Dock = Point & { cargo: number; occupant: number | null; unloadRate: number; angle: number };
type ShipState = 'sailing' | 'docking' | 'unloading' | 'waiting';
type Ship = Point & {
  id: number;
  cargoType: number;
  cargo: number;
  /** Original cargo positions; null marks a unit already delivered. */
  cargoSlots?: (number | null)[];
  size: number;
  angle: number;
  speed: number;
  state: ShipState;
  path: Point[];
  dock: Dock | null;
  targetDock?: Dock | null;
  unloadTime: number;
  entered: boolean;
  /** Time spent displaying the incoming-boat warning; absent after arrival. */
  spawnElapsed?: number;
  /** Per-boat warning state and time since last warning horn. */
  warning?: boolean;
  warningTimer?: number;
};

type Pacing = {from: number; interval: number; maxSmall: number; maxMedium: number; maxLarge: number;
  cargoTypes?: number; allowMultiCargo?: boolean};
type Level = { width: number; height: number; docks: Dock[]; land: Point[][]; pacing: Pacing[] };

export interface GameCallbacks {
  onScore?: (score: number) => void;
  onGameOver?: (score: number) => void;
  onStatus?: (message: string) => void;
}

export interface GameController {
  start(): void;
  pause(): void;
  resume(): void;
  restart(): void;
  destroy(): void;
  setEffectsVolume(volume: number): void;
  setAutoDock(enabled: boolean): void;
  setFastForward(enabled: boolean): void;
  snapshot(shiftId: string): ShiftSave | null;
  restore(snapshot: ShiftSave): boolean;
}

function parseLevel(text: string): Level {
  const lines = text.split(/\r?\n/).map(line => line.trim());
  const mapLine = lines.find(line => line.startsWith('mapSize '));
  const size = mapLine?.split(/\s+/).slice(1).map(Number) ?? [];
  const width = size[0] || 1024;
  const height = size[1] || 768;
  const docks: Dock[] = [];
  const land: Point[][] = [];
  const pacing: Pacing[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (lines[i] === 'dockElement') {
      const [x, y] = (lines[i + 1] || '').split(/\s+/).map(Number);
      const cargo = Number(lines[i + 6]);
      const unloadRate = Number(lines[i + 4]);
      const angle = Number(lines[i + 2]);
      if (Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(cargo)) {
        docks.push({ x, y: height - y, cargo, occupant: null, unloadRate: unloadRate > 0 ? unloadRate : 1, angle });
      }
    } else if (lines[i] === 'landElement') {
      const n = Number(lines[i + 1]);
      if (!Number.isInteger(n) || n < 3 || n > 1000 || i + 1 + n >= lines.length) continue;
      const polygon: Point[] = [];
      for (let j = 0; j < n; j++) {
        const [x, y] = lines[i + 2 + j].split(/\s+/).map(Number);
        if (Number.isFinite(x) && Number.isFinite(y)) polygon.push({ x: x + width / 2, y: height / 2 - y });
      }
      if (polygon.length === n) land.push(polygon);
      i += n + 1;
    } else if (lines[i] === 'pacingElement') {
      const from = Number(lines[i + 1]?.split(/\s+/)[0]);
      const parameters = lines[i + 2]?.split(/\s+/).map(Number) || [];
      const interval = parameters[0];
      if (Number.isFinite(from) && interval > 0) pacing.push({from, interval, maxSmall: parameters[3] || 0,
        maxMedium: parameters[4] || 0, maxLarge: parameters[5] || 0,
        cargoTypes: parameters[1] > 0 ? parameters[1] : undefined,
        allowMultiCargo: parameters[2] === 1});
    }
  }
  if (!docks.length) throw new Error('The selected level does not contain any docks.');
  return { width, height, docks, land, pacing };
}

/** Metadata required to reject saves from different or incompatible level data. */
export function saveLevelForAssets(levelText: string): SaveLevel {
  const level = parseLevel(levelText);
  return { fingerprint: fingerprintLevel(levelText), width: level.width, height: level.height,
    dockCargoTypes: level.docks.map(dock => dock.cargo) };
}

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));

function insidePolygon(p: Point, polygon: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i], b = polygon[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Closest shoreline point, used to distinguish a dock departure from a
 * gesture that starts on the boundary and heads into land. */
function nearestShore(point: Point, polygon: Point[]): {point: Point; distanceSquared: number} {
  let nearest = {point: polygon[0], distanceSquared: Infinity};
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    const dx = b.x - a.x, dy = b.y - a.y, lengthSquared = dx * dx + dy * dy;
    if (lengthSquared < 1e-18) continue;
    const t = clamp(((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared, 0, 1);
    const closest = {x: a.x + t * dx, y: a.y + t * dy};
    const distanceSquared = (point.x - closest.x) ** 2 + (point.y - closest.y) ** 2;
    if (distanceSquared < nearest.distanceSquared) nearest = {point: closest, distanceSquared};
  }
  return nearest;
}

/** Clip a player's route to the first shoreline it crosses. */
function clipSegment(start: Point, end: Point, polygons: Point[][]): Point | null {
  const rx = end.x - start.x, ry = end.y - start.y;
  const length = Math.hypot(rx, ry);
  if (length < 1e-9) return null;
  let earliest = Infinity;
  for (const polygon of polygons) {
    const nearest = nearestShore(start, polygon);
    const onBoundary = nearest.distanceSquared < 1e-12;
    const startsInside = !onBoundary && insidePolygon(start, polygon);
    if (onBoundary) {
      // The ray-casting test assigns boundary points inconsistently. Look just
      // ahead instead, so a dock on the shore can leave but not enter land.
      const probe = {x: start.x + rx / length * 1e-4, y: start.y + ry / length * 1e-4};
      if (insidePolygon(probe, polygon) && nearestShore(probe, polygon).distanceSquared >= 1e-12) return {...start};
    } else if (startsInside) {
      // A previously saved boat can already be inside land. Permit it to head
      // toward the nearest shore, but never farther into the polygon.
      const toShore = {x: nearest.point.x - start.x, y: nearest.point.y - start.y};
      if (rx * toShore.x + ry * toShore.y <= 0) return {...start};
    }
    const crossings: number[] = [];
    for (let i = 0; i < polygon.length; i++) {
      const a = polygon[i], b = polygon[(i + 1) % polygon.length];
      const sx = b.x - a.x, sy = b.y - a.y;
      const denominator = rx * sy - ry * sx;
      if (Math.abs(denominator) < 1e-9) continue;
      const qx = a.x - start.x, qy = a.y - start.y;
      const t = (qx * sy - qy * sx) / denominator;
      const u = (qx * ry - qy * rx) / denominator;
      if (t > 1e-9 && t <= 1 && u >= 0 && u <= 1) crossings.push(t);
    }
    crossings.sort((a, b) => a - b);
    // Starting inside is only allowed as an escape. Ignore the first exit,
    // while still stopping a segment that re-enters a concave shoreline.
    const distinct = crossings.filter((t, i) => i === 0 || t - crossings[i - 1] > 1e-9);
    if (distinct[startsInside ? 1 : 0] !== undefined) earliest = Math.min(earliest, distinct[startsInside ? 1 : 0]);
  }
  return Number.isFinite(earliest) ? {x: start.x + rx * earliest, y: start.y + ry * earliest} : null;
}

/** Find the first shoreline crossed by the boat's center during this frame. */
function shoreContact(start: Point, end: Point, polygon: Point[]): {nx: number; ny: number; t: number} | null {
  const rx = end.x - start.x, ry = end.y - start.y;
  let earliest = Infinity, normal: {nx: number; ny: number; t: number} | null = null;
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    const sx = b.x - a.x, sy = b.y - a.y;
    const denominator = rx * sy - ry * sx;
    if (Math.abs(denominator) < 1e-9) continue;
    const qx = a.x - start.x, qy = a.y - start.y;
    const t = (qx * sy - qy * sx) / denominator;
    const u = (qx * ry - qy * rx) / denominator;
    if (t < -1e-8 || t > 1 || u < 0 || u > 1 || t >= earliest) continue;
    const length = Math.hypot(sx, sy);
    if (length < 1e-9) continue;
    let nx = -sy / length, ny = sx / length;
    const x = start.x + rx * t, y = start.y + ry * t;
    if (insidePolygon({x: x + nx * .1, y: y + ny * .1}, polygon)) { nx = -nx; ny = -ny; }
    // A boat leaving a berth on the boundary is allowed to move outward.
    if (rx * nx + ry * ny >= -1e-9) continue;
    earliest = t;
    normal = {nx, ny, t};
  }
  return normal;
}

/** Narrow-phase hull overlap: much closer to the narrow native boat polygons
 * than treating each boat as a circle as long as the whole hull. */
function hull(ship: Ship): Point[] {
  const shape = [[13,0],[6,-4],[-1,-6],[-7,-5],[-12,-3],[-12,3],[-7,5],[-1,6],[6,4]];
  const front = [13,15,22][ship.size], back = [12,22,41][ship.size], halfWidth = [6,7,9][ship.size];
  const c = Math.cos(ship.angle), s = Math.sin(ship.angle);
  return shape.map(([x,y]) => {
    const localX = x >= 0 ? x * front / 13 : x * back / 12;
    const localY = y * halfWidth / 6;
    return {x: ship.x + localX * c - localY * s, y: ship.y + localX * s + localY * c};
  });
}

function hullsOverlap(a: Ship, b: Ship): boolean {
  if (distance(a, b) > [13,22,41][a.size] + [13,22,41][b.size]) return false;
  const first = hull(a), second = hull(b);
  for (const polygon of [first, second]) {
    for (let i = 0; i < polygon.length; i++) {
      const p = polygon[i], q = polygon[(i + 1) % polygon.length];
      const nx = -(q.y - p.y), ny = q.x - p.x;
      const aa = first.map(point => point.x * nx + point.y * ny);
      const bb = second.map(point => point.x * nx + point.y * ny);
      if (Math.max(...aa) < Math.min(...bb) || Math.max(...bb) < Math.min(...aa)) return false;
    }
  }
  return true;
}

/**
 * Create a new game for the imported level. Does not start until start() is called.
 * Pointer coordinates are transformed from CSS pixels into level coordinates.
 */
export function createGame(canvas: HTMLCanvasElement, assets: GameAssets, callbacks: GameCallbacks = {}): GameController {
  const context = canvas.getContext('2d');
  if (!context) throw new Error('Canvas is not available on this device.');
  const ctx: CanvasRenderingContext2D = context;
  const reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
  const level = parseLevel(assets.levelText);
  canvas.width = level.width;
  canvas.height = level.height;
  canvas.style.touchAction = 'none';

  const audio = new Map<string, HTMLAudioElement>();
  const audioUrls: string[] = [];
  for (const [name, blob] of Object.entries(assets.sounds)) {
    const url = URL.createObjectURL(blob);
    audioUrls.push(url);
    const element = new Audio(url);
    element.preload = 'auto';
    audio.set(name.replace(/\.[^.]+$/, '').toLowerCase(), element);
  }
  let effectsVolume = 0.65;
  let autoDockEnabled = true;
  let fastForwardEnabled = false;
  function sound(name: string) {
    const element = audio.get(name.toLowerCase());
    if (!element || effectsVolume <= 0) return;
    try {
      // The same sound can overlap when multiple ships arrive in quick succession.
      const playback = element.cloneNode() as HTMLAudioElement;
      playback.volume = effectsVolume;
      void playback.play().catch(() => { /* Browsers may restrict audio until a tap. */ });
    } catch { /* Audio is optional; never interrupt play. */ }
  }

  let ships: Ship[] = [];
  let score = 0;
  let nextId = 0;
  const pressureConfig = parsePressureConfig(assets.levelText);
  const readLevelNumber = (key: string, fallback: number) => {
    const line = assets.levelText.split(/\r?\n/).find(row => row.trim().startsWith(key + ' '));
    const value = Number(line?.trim().split(/\s+/)[1]);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
  };
  const initialPacing: Pacing = { from: 0, interval: pressureConfig.initialBoatInterval,
    maxSmall: readLevelNumber('maxSmallBoats', 999), maxMedium: readLevelNumber('maxMediumBoats', 0),
    maxLarge: readLevelNumber('maxLargeBoats', 0),
    cargoTypes: readLevelNumber('cargoTypes', new Set(level.docks.map(dock => dock.cargo)).size),
    allowMultiCargo: readLevelNumber('allowMultiCargoBoats', 0) !== 0 };
  let activePacing = {...initialPacing};
  let pressure = initialPressure(pressureConfig);
  let elapsed = 0;
  let running = false;
  let destroyed = false;
  let gameOver = false;
  let lastFrame = 0;
  let animationFrame = 0;
  type ActiveRoute = {
    ship: Ship;
    draft: Point[];
    blocked: boolean;
    targetDock: Dock | null;
    lastTouch: Point;
    startTouch: Point;
    moved: boolean;
  };
  const routes = new Map<number, ActiveRoute>();
  const pendingTaps = new Map<number, { start: Point; moved: boolean }>();
  let selectedShipId: number | null = null;
  let selectionEdited = false;
  let routeCursor: Point | null = null;
  const TAP_THRESHOLD = 10;
  const DOCK_TAP_RADIUS = 48;
  const SEA_EDGE_MARGIN = 48;
  const CURSOR_STEP = 48;
  const FINE_CURSOR_STEP = 16;
  type WakeSegment = Point & { angle: number; age: number; size: number };
  type BoatWake = { sinceLast: number; segments: WakeSegment[] };
  const wakes = new Map<number, BoatWake>();
  let routeFlash: (Point & { age: number }) | null = null;
  // The HD executable gives each boat 20 wake sprites, emits them at
  // size-specific intervals, and fades them over three to five seconds.
  const wakeIntervals = [.15, .3, .5];
  const wakeLifetimes = [3, 4, 5];
  const wakeScales = [.75, .95, 1.15];
  const wakeOffsets = [4, 12, 28];

  function ageWakes(dt: number) {
    for (const wake of wakes.values()) {
      for (const segment of wake.segments) segment.age += dt;
      wake.segments = wake.segments.filter(segment => segment.age < wakeLifetimes[segment.size]);
    }
  }

  function leaveWake(ship: Ship, previous: Point, dt: number) {
    if (dt <= 0 || distance(ship, previous) < 1e-8) return;
    let wake = wakes.get(ship.id);
    if (!wake) { wake = { sinceLast: 0, segments: [] }; wakes.set(ship.id, wake); }
    const interval = wakeIntervals[ship.size];
    wake.sinceLast += dt;
    while (wake.sinceLast >= interval) {
      wake.sinceLast -= interval;
      const progress = clamp(1 - wake.sinceLast / dt, 0, 1);
      const back = wakeOffsets[ship.size];
      wake.segments.push({
        x: previous.x + (ship.x - previous.x) * progress - Math.cos(ship.angle) * back,
        y: previous.y + (ship.y - previous.y) * progress - Math.sin(ship.angle) * back,
        angle: ship.angle, age: wake.sinceLast, size: ship.size,
      });
      if (wake.segments.length > 20) wake.segments.shift();
    }
  }

  // The HD app measures auto-docking from a point 20 units in front of
  // the berth. Drawn routes target a point 10 units in front of it.
  function dockApproach(dock: Dock, offset: number): Point {
    const angle = -dock.angle * Math.PI / 180;
    return { x: dock.x - Math.cos(angle) * offset, y: dock.y - Math.sin(angle) * offset };
  }
  function hasCargoFor(ship: Ship, type: number): boolean {
    return ship.cargo > 0 && (ship.cargoSlots ? ship.cargoSlots.includes(type) : ship.cargoType === type);
  }
  function drawnDock(ship: Ship, point: Point): Dock | null {
    if (ship.cargo <= 0) return null;
    return level.docks.find(dock => {
      // A manually drawn route checks whether the dock is blocked, not whether
      // another boat occupies it. Treasure Island has no blocking monsters.
      if (!hasCargoFor(ship, dock.cargo)) return false;
      const approach = dockApproach(dock, 10);
      return distance(point, approach) < 40 && distance(ship, approach) > 40;
    }) || null;
  }

  function updateScore() { callbacks.onScore?.(score); }
  function reset() {
    fastForwardEnabled = false;
    ships = [];
    for (const dock of level.docks) dock.occupant = null;
    score = 0;
    nextId = 0;
    elapsed = 0;
    activePacing = {...initialPacing};
    pressure = initialPressure(pressureConfig);
    routes.clear();
    pendingTaps.clear();
    clearSelection();
    wakes.clear();
    routeFlash = null;
    gameOver = false;
    lastFrame = 0;
    updateScore();
    callbacks.onStatus?.('Draw a route from each boat to a matching dock.');
  }

  function spawn(): boolean {
    const counts = [0, 0, 0];
    for (const ship of ships) counts[ship.size]++;
    const size = chooseBoatSize(counts, [activePacing.maxSmall, activePacing.maxMedium, activePacing.maxLarge]);
    if (size === null) return false;
    const candidate = chooseSpawnCandidate(level.width, level.height, size, c => {
      if (level.land.some(p => insidePolygon(c.entry, p) || insidePolygon(c.clearance, p))) return false;
      if (clipSegment(c.entry, c.clearance, level.land)) return false;
      return !ships.some(ship => distance(ship, c.entry) < [50, 60, 75][size]);
    });
    if (!candidate) return false;
    const stage = level.pacing.find(pacing => pacing.from === activePacing.from);
    const allTypes = [...new Set(level.docks.map(dock => dock.cargo))].sort((a, b) => a - b);
    const typeCount = activePacing.cargoTypes ?? stage?.cargoTypes ?? initialPacing.cargoTypes ?? allTypes.length;
    const cargoTypes = allTypes.slice(0, Math.max(1, Math.floor(typeCount)));
    const chooseCargo = () => cargoTypes[Math.floor(Math.random() * cargoTypes.length)];
    const initialCargoType = chooseCargo();
    const multi = activePacing.allowMultiCargo ?? stage?.allowMultiCargo ?? initialPacing.allowMultiCargo ?? false;
    const cargoSlots = multi ? Array.from({length: [1,2,4][size]}, chooseCargo) : undefined;
    const cargoType = cargoSlots?.[0] ?? initialCargoType;
    ships.push({
      id: nextId++, x: candidate.start.x, y: candidate.start.y, angle: candidate.angle, speed: [40,20,10][size],
      size, cargoType, cargo: [1,2,4][size],
      ...(cargoSlots ? {cargoSlots} : {}),
      state: 'sailing', path: [], dock: null, unloadTime: 0, entered: false, spawnElapsed: 0,
    });
    return true;
  }

  function endGame() {
    if (gameOver) return;
    gameOver = true;
    running = false;
    routes.clear();
    pendingTaps.clear();
    selectedShipId = null;
    selectionEdited = false;
    routeCursor = null;
    sound('crash');
    callbacks.onStatus?.('Collision! Try again?');
    callbacks.onGameOver?.(score);
  }

  function firstShoreContact(start: Point, end: Point, dock?: Dock | null) {
    let first: ReturnType<typeof shoreContact> = null;
    for (const polygon of level.land) {
      let contact = shoreContact(start, end, polygon);
      // Old saved shifts can contain a boat inside land. Let it escape, but
      // reflect an incoming heading back toward the nearest shoreline.
      if (insidePolygon(start, polygon)) {
        const nearest = nearestShore(start, polygon);
        const length = Math.sqrt(nearest.distanceSquared);
        if (length > 1e-6) {
          const nx = (nearest.point.x - start.x) / length, ny = (nearest.point.y - start.y) / length;
          if ((end.x - start.x) * nx + (end.y - start.y) * ny < -1e-9) contact = {nx, ny, t: 0};
        }
      }
      if (!contact || (dock && distance(end, dock) < 1e-7 && contact.t >= 1 - 1e-8)) continue;
      if (!first || contact.t < first.t) first = contact;
    }
    return first;
  }

  function bounceFromShore(ship: Ship, start: Point, end: Point, contact: NonNullable<ReturnType<typeof shoreContact>>) {
    const length = distance(start, end);
    const vx = (end.x - start.x) / length, vy = (end.y - start.y) / length;
    const intoLand = vx * contact.nx + vy * contact.ny;
    ship.x = start.x;
    ship.y = start.y;
    ship.angle = Math.atan2(vy - 2 * intoLand * contact.ny, vx - 2 * intoLand * contact.nx);
    ship.path.length = 0;
    ship.targetDock = null;
    if (ship.dock?.occupant === ship.id) ship.dock.occupant = null;
    ship.dock = null;
    ship.state = 'sailing';
    callbacks.onStatus?.('The boat bounced off the shore. Draw a new route.');
  }

  function update(dt: number) {
    ageWakes(dt);
    if (routeFlash) {
      routeFlash.age += dt;
      if (routeFlash.age >= .375) routeFlash = null;
    }
    // Warnings belong to individual boats. The original excludes boats still
    // entering and uses their size-specific radii and a four-second horn timer.
    for (const ship of ships) {
      ship.warning = false;
      ship.warningTimer = (ship.warningTimer ?? 0) + dt;
    }
    for (let i = 0; i < ships.length; i++) {
      for (let j = i + 1; j < ships.length; j++) {
        const a = ships[i], b = ships[j];
        if (!a.entered || !b.entered) continue;
        if (distance(a, b) < [20, 30, 40][a.size] + [20, 30, 40][b.size]) {
          a.warning = true;
          b.warning = true;
        }
      }
    }
    for (const ship of ships) {
      if (ship.warning && (ship.warningTimer ?? 0) > 4) {
        sound(ship.size === 2 ? 'warningLarge' : 'warningSmall');
        ship.warningTimer = 0;
      }
    }
    elapsed += dt;
    const decision = advancePressure(pressure, pressureConfig, {
      boats: ships.map(ship => ({size: ship.size as 0 | 1 | 2, spawning: ship.spawnElapsed !== undefined,
        unloaded: ship.cargo === 0, docked: ship.state === 'unloading' || ship.state === 'waiting',
        warning: !!ship.warning})),
      occupiedDocks: level.docks.filter(dock => dock.occupant !== null).length,
      totalDocks: level.docks.length,
    }, dt, activePacing.interval);
    pressure = decision.state;
    if (decision.applyPacing) activePacing = level.pacing.filter(p => p.from <= score).at(-1) || activePacing;
    if (decision.shouldSpawn && spawn()) pressure = recordSuccessfulSpawn(pressure);
    for (const ship of ships) {
      if (ship.spawnElapsed !== undefined) {
        ship.spawnElapsed += dt;
        if (ship.spawnElapsed > 2) delete ship.spawnElapsed;
        continue;
      }
      if (ship.state === 'docking') {
        const dock = ship.dock!;
        const previous = { x: ship.x, y: ship.y };
        const remaining = distance(ship, dock);
        const step = Math.min(remaining, ship.speed * dt);
        if (remaining > 0) {
          const next = {x: ship.x + (dock.x - ship.x) / remaining * step,
            y: ship.y + (dock.y - ship.y) / remaining * step};
          const contact = firstShoreContact(previous, next, dock);
          if (contact) { bounceFromShore(ship, previous, next, contact); continue; }
          ship.x = next.x;
          ship.y = next.y;
        }
        leaveWake(ship, previous, dt);
        if (remaining <= step + .01) {
          ship.x = dock.x; ship.y = dock.y;
          dock.occupant = ship.id;
          ship.state = 'unloading';
          ship.unloadTime = 2 / dock.unloadRate;
          sound('shipBell');
          callbacks.onStatus?.('Unloading cargo…');
        }
        continue;
      }
      if (ship.state === 'unloading') {
        ship.unloadTime -= dt;
        if (ship.unloadTime <= 0) {
          // The iPad app unloads each cargo unit separately at two seconds per
          // unit, divided by the dock's speed-up factor. Only matching cargo
          // is removed; other colours remain in their original slots.
          const dock = ship.dock!;
          if (!hasCargoFor(ship, dock.cargo)) {
            ship.state = 'waiting';
            continue;
          }
          if (ship.cargoSlots) {
            ship.cargoSlots[ship.cargoSlots.indexOf(dock.cargo)] = null;
            const nextType = ship.cargoSlots.find(type => type !== null);
            if (nextType !== undefined && nextType !== null) ship.cargoType = nextType;
          }
          score++;
          ship.cargo--;
          sound('unloaded');
          updateScore();
          if (hasCargoFor(ship, dock.cargo)) ship.unloadTime += 2 / dock.unloadRate;
          else {
            ship.state = 'waiting';
            ship.path = [];
            ship.angle = -dock.angle * Math.PI / 180 + Math.PI;
            callbacks.onStatus?.(ship.cargo > 0
              ? 'Draw a route to a dock for the remaining cargo.'
              : 'Cargo delivered! Draw a route back out to sea.');
          }
        }
        continue;
      }
      if (ship.state === 'waiting') continue;
      const previous = { x: ship.x, y: ship.y };
      const traveled: {start: Point; end: Point}[] = [];
      // The original advances the boat along the actual path, consuming
      // speed × elapsed time across as many path segments as necessary. Its
      // heading turns separately; steering the velocity toward each waypoint
      // instead cuts corners and causes large, unintentional detours.
      let remainingTravel = ship.speed * dt;
      while (ship.path.length && remainingTravel > 0) {
        const target = ship.path[0];
        const dx = target.x - ship.x, dy = target.y - ship.y;
        const length = Math.hypot(dx, dy);
        if (length < 1e-8) { ship.path.shift(); continue; }
        const step = Math.min(remainingTravel, length);
        const direction = Math.atan2(dy, dx);
        const turn = Math.atan2(Math.sin(direction - ship.angle), Math.cos(direction - ship.angle));
        const maxTurn = [120, 40, 10][ship.size] * Math.PI / 180;
        ship.angle += clamp(turn, -maxTurn * step / ship.speed, maxTurn * step / ship.speed);
        const start = {x: ship.x, y: ship.y};
        ship.x += dx / length * step;
        ship.y += dy / length * step;
        if (step > 0) traveled.push({start, end: {x: ship.x, y: ship.y}});
        remainingTravel -= step;
        if (length - step < 1e-8) ship.path.shift();
      }
      if (remainingTravel > 0 && !ship.path.length && !ship.targetDock) {
        const start = {x: ship.x, y: ship.y};
        ship.x += Math.cos(ship.angle) * remainingTravel;
        ship.y += Math.sin(ship.angle) * remainingTravel;
        traveled.push({start, end: {x: ship.x, y: ship.y}});
      }

      // A frame can consume several short route segments. Testing only the
      // straight line between the frame's endpoints can miss an excursion
      // into land followed by a turn back to water.
      let hitShore = false;
      for (const segment of traveled) {
        const contact = firstShoreContact(segment.start, segment.end, ship.targetDock);
        if (!contact) continue;
        bounceFromShore(ship, segment.start, segment.end, contact);
        hitShore = true;
        break;
      }

      // While following a curve the rendered heading may lag behind the
      // traveled segment. Use the actual motion, not that visual heading,
      // when deciding whether the boat crossed a boundary and how to reflect.
      const dx = ship.x - previous.x, dy = ship.y - previous.y;
      const moved = Math.hypot(dx, dy);
      let motionX = moved > 1e-9 ? dx / moved : Math.cos(ship.angle);
      let motionY = moved > 1e-9 ? dy / moved : Math.sin(ship.angle);

      if (!ship.entered && ship.x >= 0 && ship.x <= level.width && ship.y >= 0 && ship.y <= level.height) ship.entered = true;
      if (ship.entered && ship.cargo > 0) {
        let bounced = false;
        if (ship.x < 0 || ship.x > level.width) { ship.x = previous.x; motionX = -motionX; bounced = true; }
        if (ship.y < 0 || ship.y > level.height) { ship.y = previous.y; motionY = -motionY; bounced = true; }
        if (bounced) { ship.angle = Math.atan2(motionY, motionX); ship.path.length = 0; ship.targetDock = null; }
      }

      // Auto-docking is a separate convenience in the original app. A ship
      // should not divert from an unrelated route just because it sails near a
      // berth, and should never auto-dock while its path is being edited.
      if (!hitShore && ship.cargo > 0 && (ship.targetDock || ![...routes.values()].some(route => route.ship === ship))) {
        const activeTarget = ship.targetDock;
        const canAutoDock = autoDockEnabled && !activeTarget && ship.path.length === 0 && !ship.warning;
        const dock = level.docks.find(candidate => {
          if (!hasCargoFor(ship, candidate.cargo) || candidate.occupant !== null) return false;
          if (activeTarget) return activeTarget === candidate && ship.path.length === 0 && distance(ship, candidate) < .01;
          if (!canAutoDock || distance(ship, dockApproach(candidate, 20)) >= 24) return false;
          const clipped = clipSegment(ship, candidate, level.land);
          return !clipped || distance(clipped, candidate) < 1e-7;
        });
        if (dock) {
          ship.dock = dock;
          ship.targetDock = null;
          ship.state = 'docking';
          ship.path.length = 0;
        }
      }
      leaveWake(ship, previous, dt);
    }
    // Empty boats leave safely. Behavior of loaded boats at the edge is kept
    // deliberately separate while original handling is verified.
    ships = ships.filter(ship => {
      if (ship.x > -80 && ship.x < level.width + 80 && ship.y > -80 && ship.y < level.height + 80) return true;
      if (ship.dock && ship.dock.occupant === ship.id) ship.dock.occupant = null;
      return false;
    });
    const activeIds = new Set(ships.map(ship => ship.id));
    for (const id of wakes.keys()) if (!activeIds.has(id)) wakes.delete(id);
    for (let i = 0; i < ships.length; i++) {
      for (let j = i + 1; j < ships.length; j++) {
        const a = ships[i], b = ships[j];
        if (a.spawnElapsed === undefined && b.spawnElapsed === undefined && hullsOverlap(a, b)) { endGame(); return; }
      }
    }
  }

  function drawPath(points: Point[], start: Point, valid: boolean) {
    if (!points.length) return;
    ctx.save();
    ctx.beginPath();
    ctx.moveTo(start.x, start.y);
    for (const p of points) ctx.lineTo(p.x, p.y);
    // cBoat::drawPath uses a continuous translucent blue line for routes
    // ending at a dock or map edge, and an opaque red line otherwise.
    ctx.strokeStyle = valid ? 'rgba(166, 196, 227, .4)' : 'rgb(217, 85, 77)';
    ctx.lineWidth = valid ? 4 : 3;
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    ctx.setLineDash([]);
    ctx.stroke();
    ctx.restore();
  }

  function drawWakes() {
    if (!assets.sprites.complete || !(assets.sprites.naturalWidth >= 175 && assets.sprites.naturalHeight >= 44)) return;
    for (const wake of wakes.values()) for (const segment of wake.segments) {
      const progress = segment.age / wakeLifetimes[segment.size];
      const scale = Math.max(0, wakeScales[segment.size] - progress);
      if (scale === 0) continue;
      ctx.save();
      ctx.translate(segment.x, segment.y);
      ctx.rotate(segment.angle);
      ctx.globalAlpha = 1 - progress;
      // Reuse the foam sprite from the player's own HD atlas; no game artwork
      // is included in the repository.
      ctx.drawImage(assets.sprites, 146, 22, 29, 22, -14.5 * scale, -11 * scale, 29 * scale, 22 * scale);
      ctx.restore();
    }
  }

  function drawRouteFlash() {
    if (!routeFlash || !assets.sprites.complete || !(assets.sprites.naturalWidth >= 32 && assets.sprites.naturalHeight >= 128)) return;
    // The HD app uses the atlas's soft 32 × 32 white sprite, starting at
    // 75% opacity and triple size, then fades and shrinks it over 0.375 s.
    const scale = 3 - routeFlash.age * 2;
    ctx.save();
    ctx.globalAlpha = .75 - routeFlash.age * 2;
    ctx.drawImage(assets.sprites, 0, 96, 32, 32,
      routeFlash.x - 16 * scale, routeFlash.y - 16 * scale, 32 * scale, 32 * scale);
    ctx.restore();
  }

  function routeIsValid(ship: Ship, points: Point[]): boolean {
    const end = points.at(-1);
    if (!end) return false;
    return ship.cargo > 0
      ? !!ship.targetDock
      : end.x <= 15 || end.x >= level.width - 15 || end.y <= 15 || end.y >= level.height - 15;
  }

  function drawWarning(ship: Ship) {
    if (!ship.warning || !assets.sprites.complete || !(assets.sprites.naturalWidth >= 162 && assets.sprites.naturalHeight >= 96)) return;
    const widths = [37, 50, 75];
    const offsets = [0, -4, -10];
    const width = widths[ship.size];
    ctx.save();
    ctx.translate(ship.x, ship.y);
    ctx.rotate(ship.angle);
    // The controller draws the size-specific red warning outline beneath the
    // boat, aligned to the native sprite's center offset.
    ctx.drawImage(assets.sprites, [0, 37, 87][ship.size], 64, width, 32,
      offsets[ship.size] - width / 2, -16, width, 32);
    ctx.restore();
  }

  function drawArrival(ship: Ship) {
    const distance = [30, 35, 45][ship.size] + (reducedMotion?.matches ? 0 : 5 * Math.sin(elapsed * 5));
    ctx.save();
    ctx.translate(ship.x + Math.cos(ship.angle) * distance, ship.y + Math.sin(ship.angle) * distance);
    ctx.rotate(ship.angle);
    if (assets.sprites.complete && assets.sprites.naturalWidth >= 71 && assets.sprites.naturalHeight >= 63) {
      // The controller places this 37 × 27 arrow ahead of a spawning boat.
      ctx.drawImage(assets.sprites, 34, 36, 37, 27, -18.5, -13.5, 37, 27);
    } else {
      ctx.fillStyle = '#ffbe39';
      ctx.beginPath(); ctx.moveTo(-16, 0); ctx.lineTo(12, -10); ctx.lineTo(12, 10); ctx.closePath(); ctx.fill();
    }
    ctx.restore();
  }

  function drawShip(ship: Ship) {
    ctx.save();
    ctx.translate(ship.x, ship.y);
    ctx.rotate(ship.angle);
    const length = [32, 44, 70][ship.size];
    const height = [16, 18, 22][ship.size];
    ctx.shadowColor = 'rgba(0, 21, 34, .55)';
    ctx.shadowBlur = 5;
    ctx.shadowOffsetY = 2;
    if (assets.sprites.complete && assets.sprites.naturalWidth > 0) {
      // The native hull has a red unrouted frame and a grey routed frame;
      // an empty boat waiting at a dock also uses the grey frame.
      const sx = [0, 32, 76][ship.size];
      const routed = ship.state !== 'sailing' || routeIsValid(ship, ship.path);
      const sy = routed ? [16, 18, 22][ship.size] : 0;
      ctx.drawImage(assets.sprites, sx, sy, length, height, -length / 2, -height / 2, length, height);
    } else {
      ctx.fillStyle = '#f5f2e7';
      ctx.beginPath(); ctx.ellipse(0, 0, length / 2, height / 2, 0, 0, Math.PI * 2); ctx.fill();
    }
    ctx.shadowColor = 'transparent';
    if (ship.cargo) {
      // Cargo is a 16 × 16 child sprite positioned along the native hull.
      const positions = [[-2], [2, -7], [0, -9, -18, -27]][ship.size];
      const slots = ship.cargoSlots ?? positions.map((_, i) => i < positions.length - ship.cargo ? null : ship.cargoType);
      for (let i = 0; i < slots.length; i++) {
        const type = slots[i];
        if (type === null) continue;
        const x = positions[i];
        const source = [[0, 32], [16, 32], [0, 48]][type];
        if (source && assets.sprites.complete && assets.sprites.naturalWidth >= source[0] + 16 && assets.sprites.naturalHeight >= source[1] + 16) {
          ctx.drawImage(assets.sprites, source[0], source[1], 16, 16, x - 8, -8, 16, 16);
        } else {
          ctx.fillStyle = type === 0 ? '#ffbe39' : '#aa50dc';
          ctx.fillRect(x - 3.5, -5, 7, 10);
        }
      }
    }
    ctx.restore();
  }

  function render() {
    ctx.clearRect(0, 0, level.width, level.height);
    if (assets.background.complete && assets.background.naturalWidth > 0) {
      ctx.drawImage(assets.background, 0, 0, level.width, level.height);
    } else {
      ctx.fillStyle = '#147aa4'; ctx.fillRect(0, 0, level.width, level.height);
    }
    for (const ship of ships) {
      if (![...routes.values()].some(route => route.ship === ship)) drawPath(ship.path, ship, routeIsValid(ship, ship.path));
    }
    for (const {ship, draft} of routes.values()) drawPath(draft, ship, routeIsValid(ship, draft));
    drawWakes();
    for (const ship of ships) if (ship.spawnElapsed === undefined) drawWarning(ship);
    drawSelectionOverlay();
    for (const ship of ships) if (ship.spawnElapsed === undefined) drawShip(ship);
    for (const ship of ships) if (ship.spawnElapsed !== undefined) drawArrival(ship);
    drawRouteFlash();
  }

  function frame(timestamp: number) {
    if (destroyed || !running) return;
    const dt = lastFrame ? Math.min((timestamp - lastFrame) / 1000, .05) : 0;
    lastFrame = timestamp;
    // The original defaults to a 1.5× simulation multiplier in fast-forward.
    update(dt * (fastForwardEnabled ? 1.5 : 1));
    render();
    if (running) animationFrame = requestAnimationFrame(frame);
  }

  function isPointInLand(point: Point): boolean {
    return level.land.some(polygon => insidePolygon(point, polygon));
  }
  function isShipSelectable(ship: Ship): boolean {
    return ship.spawnElapsed === undefined && ship.state !== 'docking' && ship.state !== 'unloading';
  }
  function clearSelection(announce = false) {
    const hadSelection = selectedShipId !== null || routeCursor !== null;
    selectedShipId = null;
    selectionEdited = false;
    routeCursor = null;
    if (announce && hadSelection) callbacks.onStatus?.('Selection cancelled.');
  }
  function getSelectedShip(): Ship | null {
    if (selectedShipId === null) return null;
    const ship = ships.find(candidate => candidate.id === selectedShipId);
    if (!ship || !isShipSelectable(ship)) {
      clearSelection();
      return null;
    }
    return ship;
  }
  function cargoName(type: number): string {
    return ['yellow', 'purple', 'red'][type] ?? `cargo ${type + 1}`;
  }
  function shipSizeLabel(ship: Ship): string {
    return ['small', 'medium', 'large'][ship.size] ?? 'boat';
  }
  function describeShipCargo(ship: Ship): string {
    if (ship.cargo <= 0) return 'empty';
    const rawTypes = ship.cargoSlots
      ? ship.cargoSlots.filter((type): type is number => type !== null)
      : [ship.cargoType];
    const uniqueTypes = [...new Set(rawTypes)];
    const label = uniqueTypes.map(cargoName).join(' and ');
    return `${label} cargo (${ship.cargo})`;
  }
  function matchingDocksFor(ship: Ship): { dock: Dock; number: number }[] {
    return level.docks
      .map((dock, index) => ({ dock, number: index + 1 }))
      .filter(({ dock }) => hasCargoFor(ship, dock.cargo));
  }
  function selectShip(ship: Ship, edited = false) {
    selectedShipId = ship.id;
    selectionEdited = edited;
    routeCursor = null;
    const size = shipSizeLabel(ship);
    if (ship.cargo > 0) {
      const matches = matchingDocksFor(ship);
      const dockHint = matches.length
        ? `Use arrow keys and Enter or tap to plot waypoints, or press ${matches.map(m => m.number).join(' or ')} when clear to dock.`
        : 'No matching dock available.';
      callbacks.onStatus?.(`Selected ${size} boat with ${describeShipCargo(ship)}. ${dockHint}`);
    } else {
      callbacks.onStatus?.(`Selected empty ${size} boat. Use arrow keys and Enter or tap waypoints out to a sea edge.`);
    }
  }
  function cycleSelection(direction: 1 | -1) {
    const selectable = ships.filter(isShipSelectable).sort((a, b) => a.id - b.id);
    if (!selectable.length) {
      clearSelection();
      callbacks.onStatus?.('No boats available to select.');
      return;
    }
    const currentIndex = selectedShipId === null
      ? -1
      : selectable.findIndex(ship => ship.id === selectedShipId);
    let target: Ship;
    if (currentIndex === -1) {
      const priority = selectable.find(ship => ship.state === 'waiting' || !routeIsValid(ship, ship.path));
      target = priority ?? (direction > 0 ? selectable[0] : selectable[selectable.length - 1]);
    } else {
      target = selectable[(currentIndex + direction + selectable.length) % selectable.length];
    }
    selectShip(target, false);
    sound('startPath');
  }
  function routeAnchor(ship: Ship): Point {
    return selectionEdited && ship.path.length ? ship.path[ship.path.length - 1] : { x: ship.x, y: ship.y };
  }
  function prepareRouteEdit(ship: Ship) {
    if (!selectionEdited) {
      ship.path = [];
      ship.targetDock = null;
      selectionEdited = true;
    }
  }
  function validateDirectSegments(start: Point, points: Point[], dock?: Dock): boolean {
    let prev = start;
    for (let i = 0; i < points.length; i++) {
      const next = points[i];
      const clipped = clipSegment(prev, next, level.land);
      if (clipped && !(dock && i === points.length - 1 && distance(clipped, dock) < 1e-7)) return false;
      prev = next;
    }
    return true;
  }
  function isNearSeaEdge(point: Point): boolean {
    return point.x <= SEA_EDGE_MARGIN || point.x >= level.width - SEA_EDGE_MARGIN ||
      point.y <= SEA_EDGE_MARGIN || point.y >= level.height - SEA_EDGE_MARGIN;
  }
  function projectSeaExit(point: Point): Point {
    const distLeft = point.x;
    const distRight = level.width - point.x;
    const distTop = point.y;
    const distBottom = level.height - point.y;
    const minDist = Math.min(distLeft, distRight, distTop, distBottom);
    const clampedX = clamp(point.x, 8, level.width - 8);
    const clampedY = clamp(point.y, 8, level.height - 8);
    if (minDist === distLeft) return { x: -20, y: clampedY };
    if (minDist === distRight) return { x: level.width + 20, y: clampedY };
    if (minDist === distTop) return { x: clampedX, y: -20 };
    return { x: clampedX, y: level.height + 20 };
  }
  function appendDirectDockLeg(ship: Ship, dock: Dock, dockNumber: number): boolean {
    if (!hasCargoFor(ship, dock.cargo)) {
      callbacks.onStatus?.(`Dock ${dockNumber} does not accept this boat's cargo.`);
      return false;
    }
    const start = routeAnchor(ship);
    const before = selectionEdited && ship.path.length >= 2
      ? ship.path[ship.path.length - 2]
      : (selectionEdited && ship.path.length === 1 ? { x: ship.x, y: ship.y } : null);
    const departureAngle = ship.state === 'waiting' && ship.dock
      ? -ship.dock.angle * Math.PI / 180 + Math.PI : ship.angle;
    const heading = { x: Math.cos(departureAngle), y: Math.sin(departureAngle) };
    const dx = before ? start.x - before.x : 0, dy = before ? start.y - before.y : 0;
    const len = Math.hypot(dx, dy);
    const naturalDir = len > 1e-9 ? { x: dx / len, y: dy / len } : heading;
    const dockAngle = -dock.angle * Math.PI / 180;
    const dockDir = { x: Math.cos(dockAngle), y: Math.sin(dockAngle) };
    const approach = dockApproach(dock, [2, 5, 10][ship.size] ?? 2);
    const candidates: Point[][] = [
      [...sampleNativeCurve(start, naturalDir, approach, dockDir), { x: dock.x, y: dock.y }],
      [...sampleNativeCurve(start, dockDir, approach, dockDir), { x: dock.x, y: dock.y }],
      [{ ...approach }, { x: dock.x, y: dock.y }],
    ];
    const leg = candidates.find(points => validateDirectSegments(start, points, dock));
    if (!leg) {
      callbacks.onStatus?.(`Path to dock ${dockNumber} is blocked by land. Add a waypoint around the shoreline first.`);
      return false;
    }
    prepareRouteEdit(ship);
    if (ship.state === 'waiting') departDock(ship);
    ship.path.push(...leg);
    ship.targetDock = dock;
    routeFlash = { x: dock.x, y: dock.y, age: 0 };
    sound('endPath');
    clearSelection();
    const occupiedNote = dock.occupant !== null ? ' Warning: dock is occupied.' : '';
    callbacks.onStatus?.(`Assigned ${shipSizeLabel(ship)} boat to dock ${dockNumber}.${occupiedNote}`);
    return true;
  }
  function appendDirectSeaExit(ship: Ship, targetEdgePoint: Point): boolean {
    if (ship.cargo > 0) {
      callbacks.onStatus?.('Unload cargo at a matching dock before sending this boat to sea.');
      return false;
    }
    const start = routeAnchor(ship);
    const exit = projectSeaExit(targetEdgePoint);
    if (clipSegment(start, exit, level.land)) {
      callbacks.onStatus?.('Path to sea edge is blocked by land. Add a waypoint around the shoreline first.');
      return false;
    }
    prepareRouteEdit(ship);
    if (ship.state === 'waiting') departDock(ship);
    ship.path.push(exit);
    ship.targetDock = null;
    routeFlash = { x: clamp(exit.x, 8, level.width - 8), y: clamp(exit.y, 8, level.height - 8), age: 0 };
    sound('endPath');
    clearSelection();
    callbacks.onStatus?.(`Sent empty ${shipSizeLabel(ship)} boat out to sea.`);
    return true;
  }
  function appendWaypoint(ship: Ship, point: Point): boolean {
    const target = { x: clamp(point.x, 8, level.width - 8), y: clamp(point.y, 8, level.height - 8) };
    if (isPointInLand(target)) {
      callbacks.onStatus?.('Cannot place a waypoint on land.');
      return false;
    }
    const start = routeAnchor(ship);
    if (distance(start, target) < 6) {
      callbacks.onStatus?.('Move farther from the current route point to place a waypoint.');
      return false;
    }
    if (clipSegment(start, target, level.land)) {
      callbacks.onStatus?.('Path is blocked by land. Place a waypoint around the shoreline first.');
      return false;
    }
    prepareRouteEdit(ship);
    if (ship.state === 'waiting') departDock(ship);
    ship.path.push(target);
    ship.targetDock = null;
    routeFlash = { ...target, age: 0 };
    if (routeCursor) routeCursor = { ...target };
    sound('startPath');
    callbacks.onStatus?.(ship.cargo > 0
      ? 'Waypoint added. Add another waypoint or select a matching dock.'
      : 'Waypoint added. Continue to a sea edge.');
    return true;
  }
  function undoWaypoint(ship: Ship) {
    if (selectionEdited && ship.path.length > 0) {
      ship.path.pop();
      ship.targetDock = null;
      if (routeCursor) routeCursor = routeAnchor(ship);
      callbacks.onStatus?.('Removed last waypoint.');
    } else {
      callbacks.onStatus?.('No waypoints to remove.');
    }
  }
  function findClickedDock(ship: Ship, point: Point): { dock: Dock; number: number } | null {
    let best: { dock: Dock; number: number; dist: number; matches: boolean } | null = null;
    for (let i = 0; i < level.docks.length; i++) {
      const dock = level.docks[i];
      const approach = dockApproach(dock, 10);
      const dist = Math.min(distance(point, dock), distance(point, approach));
      if (dist > DOCK_TAP_RADIUS) continue;
      const matches = hasCargoFor(ship, dock.cargo);
      if (!best || (matches && !best.matches) || (matches === best.matches && dist < best.dist)) {
        best = { dock, number: i + 1, dist, matches };
      }
    }
    return best ? { dock: best.dock, number: best.number } : null;
  }
  function commitPoint(ship: Ship, point: Point): boolean {
    const clickedDock = findClickedDock(ship, point);
    if (clickedDock) {
      if (ship.cargo <= 0) {
        callbacks.onStatus?.('This boat is empty. Plot a route to a sea edge.');
        return false;
      }
      return appendDirectDockLeg(ship, clickedDock.dock, clickedDock.number);
    }
    if (ship.cargo === 0 && isNearSeaEdge(point)) {
      return appendDirectSeaExit(ship, point);
    }
    return appendWaypoint(ship, point);
  }
  function drawSelectionOverlay() {
    const selected = getSelectedShip();
    if (!selected) return;
    const pulse = reducedMotion?.matches ? 0 : Math.sin(elapsed * 5) * 2;

    ctx.save();
    // 1. Keyboard route cursor and preview segment from current route anchor
    if (routeCursor) {
      const anchor = routeAnchor(selected);
      const clampedCursor = { x: clamp(routeCursor.x, 10, level.width - 10), y: clamp(routeCursor.y, 10, level.height - 10) };
      const blocked = clipSegment(anchor, routeCursor, level.land) !== null;
      ctx.beginPath();
      ctx.moveTo(anchor.x, anchor.y);
      ctx.lineTo(clampedCursor.x, clampedCursor.y);
      ctx.strokeStyle = blocked ? 'rgba(242, 114, 92, 0.9)' : 'rgba(245, 214, 151, 0.9)';
      ctx.lineWidth = 3;
      ctx.setLineDash([8, 6]);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.beginPath();
      ctx.arc(clampedCursor.x, clampedCursor.y, 11, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(9, 43, 53, 0.85)';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = blocked ? '#f2725c' : '#f5d697';
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(clampedCursor.x - 5, clampedCursor.y);
      ctx.lineTo(clampedCursor.x + 5, clampedCursor.y);
      ctx.moveTo(clampedCursor.x, clampedCursor.y - 5);
      ctx.lineTo(clampedCursor.x, clampedCursor.y + 5);
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#fff4db';
      ctx.stroke();
    }

    // 2. Highlight valid matching docks (loaded boat) or sea edge markers (empty boat)
    if (selected.cargo > 0) {
      for (const { dock, number } of matchingDocksFor(selected)) {
        const approach = dockApproach(dock, 14);
        const occupied = dock.occupant !== null;
        ctx.beginPath();
        ctx.arc(dock.x, dock.y, 26 + pulse, 0, Math.PI * 2);
        ctx.strokeStyle = occupied ? '#f2a256' : '#f5d697';
        ctx.lineWidth = 3;
        ctx.setLineDash(occupied ? [6, 4] : []);
        ctx.stroke();
        ctx.setLineDash([]);

        const badgeX = clamp(approach.x, 18, level.width - 18);
        const badgeY = clamp(approach.y, 18, level.height - 18);
        ctx.beginPath();
        ctx.arc(badgeX, badgeY, 13, 0, Math.PI * 2);
        ctx.fillStyle = '#092b35';
        ctx.fill();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = '#f5d697';
        ctx.stroke();
        ctx.fillStyle = '#fff4db';
        ctx.font = 'bold 14px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(number), badgeX, badgeY + 0.5);
      }
    } else {
      const edges: { point: Point; exit: Point; angle: number }[] = [
        { point: { x: level.width / 2, y: 20 }, exit: { x: level.width / 2, y: -20 }, angle: -Math.PI / 2 },
        { point: { x: level.width / 2, y: level.height - 20 }, exit: { x: level.width / 2, y: level.height + 20 }, angle: Math.PI / 2 },
        { point: { x: 20, y: level.height / 2 }, exit: { x: -20, y: level.height / 2 }, angle: Math.PI },
        { point: { x: level.width - 20, y: level.height / 2 }, exit: { x: level.width + 20, y: level.height / 2 }, angle: 0 },
      ];
      for (const marker of edges) {
        if (isPointInLand(marker.point) || clipSegment(marker.point, marker.exit, level.land)) continue;
        ctx.save();
        ctx.translate(marker.point.x, marker.point.y);
        ctx.rotate(marker.angle);
        ctx.beginPath();
        ctx.arc(0, 0, 16 + pulse * 0.5, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(9, 43, 53, 0.85)';
        ctx.fill();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = '#f5d697';
        ctx.stroke();
        ctx.beginPath();
        ctx.moveTo(-6, -5);
        ctx.lineTo(5, 0);
        ctx.lineTo(-6, 5);
        ctx.strokeStyle = '#fff4db';
        ctx.lineWidth = 2.5;
        ctx.lineCap = 'round';
        ctx.lineJoin = 'round';
        ctx.stroke();
        ctx.restore();
      }
    }

    // 3. Selection ring around the active boat
    const radius = [24, 32, 46][selected.size] + pulse;
    ctx.beginPath();
    ctx.arc(selected.x, selected.y, radius, 0, Math.PI * 2);
    ctx.strokeStyle = '#092b35';
    ctx.lineWidth = 6;
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(selected.x, selected.y, radius, 0, Math.PI * 2);
    ctx.strokeStyle = '#f5d697';
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.restore();
  }

  function canvasPoint(event: PointerEvent): Point {
    const rect = canvas.getBoundingClientRect();
    return { x: clamp((event.clientX - rect.left) * level.width / rect.width, -45, level.width + 45),
      y: clamp((event.clientY - rect.top) * level.height / rect.height, -45, level.height + 45) };
  }
  function pointerDown(event: PointerEvent) {
    if (!running || routes.has(event.pointerId) || pendingTaps.has(event.pointerId)) return;
    const p = canvasPoint(event);
    routeFlash = { ...p, age: 0 };
    let nearest: Ship | undefined;
    let nearestDistance = 48;
    for (const ship of ships) {
      if (!isShipSelectable(ship) || [...routes.values()].some(route => route.ship === ship)) continue;
      const d = distance(p, ship);
      if (d < nearestDistance) { nearest = ship; nearestDistance = d; }
    }
    if (!nearest) {
      if (getSelectedShip()) {
        event.preventDefault();
        pendingTaps.set(event.pointerId, { start: p, moved: false });
        canvas.setPointerCapture(event.pointerId);
      }
      return;
    }
    event.preventDefault();
    if (selectedShipId !== null && selectedShipId !== nearest.id) clearSelection();
    // The original clears the existing route as soon as the player selects a
    // ship, but the ship keeps moving while the replacement path is drawn.
    nearest.path = [];
    nearest.targetDock = null;
    // The path belongs to the boat while it is being drawn. Simulation shifts
    // completed points from this same array, so it responds before pointer-up.
    routes.set(event.pointerId, {
      ship: nearest,
      draft: nearest.path,
      blocked: false,
      targetDock: null,
      lastTouch: p,
      startTouch: p,
      moved: false,
    });
    canvas.setPointerCapture(event.pointerId);
    sound('startPath');
  }
  function departDock(ship: Ship) {
    if (ship.state !== 'waiting') return;
    const dock = ship.dock;
    if (dock) {
      ship.angle = -dock.angle * Math.PI / 180 + Math.PI;
      if (dock.occupant === ship.id) dock.occupant = null;
      ship.dock = null;
    }
    ship.state = 'sailing';
  }
  function appendClippedSegments(route: ActiveRoute, points: Point[], dock?: Dock): boolean {
    for (const [index, point] of points.entries()) {
      const start = route.draft[route.draft.length - 1] || route.ship;
      let clipped = clipSegment(start, point, level.land);
      // A berth may lie exactly on the shore; reaching that endpoint is not
      // the same as drawing through the land behind it.
      if (clipped && dock && index === points.length - 1 && distance(clipped, dock) < 1e-7) clipped = null;
      const end = clipped || point;
      if (distance(start, end) > 1e-8) {
        if (route.ship.state === 'waiting') departDock(route.ship);
        route.draft.push(end);
      }
      if (clipped) { route.blocked = true; return false; }
    }
    return true;
  }
  function appendRoutePoint(route: ActiveRoute, point: Point) {
    if (route.blocked) return;
    const previous = route.draft[route.draft.length - 1] || route.ship;
    // The HD controller tests the dock target before clipping against land.
    const target = drawnDock(route.ship, point);
    if (target) {
      // The native app removes at least two tail points, backing up about 16
      // units when possible, then curves into a size-specific approach point
      // and finishes at the center of the dock.
      const points = [{x: route.ship.x, y: route.ship.y}, ...route.draft];
      let keep = 1, removedDistance = 0;
      for (let count = points.length; count > 2; count--) {
        keep = count - 2;
        if (keep === 1) break;
        removedDistance += distance(points[count - 1], points[count - 2]);
        if (removedDistance >= 16) break;
      }
      route.draft.splice(keep - 1);
      const start = points[keep - 1];
      const before = points[keep - 2];
      const heading = {x: Math.cos(route.ship.angle), y: Math.sin(route.ship.angle)};
      const dx = before ? start.x - before.x : 0, dy = before ? start.y - before.y : 0;
      const length = Math.hypot(dx, dy);
      const direction = length > 1e-9 ? {x: dx / length, y: dy / length} : heading;
      const approach = dockApproach(target, [2, 5, 10][route.ship.size]);
      const dockAngle = -target.angle * Math.PI / 180;
      const pointsToDock = [...sampleNativeCurve(start, direction, approach,
        {x: Math.cos(dockAngle), y: Math.sin(dockAngle)}), {x: target.x, y: target.y}];
      if (appendClippedSegments(route, pointsToDock, target)) {
        routeFlash = { x: target.x, y: target.y, age: 0 };
        route.targetDock = target;
        route.ship.targetDock = target;
      }
      route.blocked = true;
      route.lastTouch = point;
      return;
    }
    const unit = (v: Point, fallback: Point): Point => {
      const length = Math.hypot(v.x, v.y);
      return length > 1e-9 ? {x: v.x / length, y: v.y / length} : fallback;
    };
    const departureAngle = route.ship.state === 'waiting' && route.ship.dock
      ? -route.ship.dock.angle * Math.PI / 180 + Math.PI : route.ship.angle;
    const heading = {x: Math.cos(departureAngle), y: Math.sin(departureAngle)};
    const before = route.draft[route.draft.length - 2];
    const startDirection = before ? unit({x: previous.x - before.x, y: previous.y - before.y}, heading) : heading;
    const endDirection = unit({x: point.x - route.lastTouch.x, y: point.y - route.lastTouch.y}, startDirection);
    // The first native touch segment starts only after 25 units and goes
    // directly to the finger; later large gaps are smoothed with a curve.
    const candidates = !route.draft.length && route.ship.state !== 'waiting'
      ? (distance(previous, point) > 25 ? [{...point}] : [])
      : nativeTouchSegment(previous, point, startDirection, endDirection);
    appendClippedSegments(route, candidates);
    route.lastTouch = point;
  }
  function pointerMove(event: PointerEvent) {
    const pending = pendingTaps.get(event.pointerId);
    if (pending) {
      if (distance(canvasPoint(event), pending.start) > TAP_THRESHOLD) pending.moved = true;
      return;
    }
    const route = routes.get(event.pointerId);
    if (!route) return;
    const point = canvasPoint(event);
    if (!route.moved && distance(point, route.startTouch) > TAP_THRESHOLD) route.moved = true;
    if (route.blocked) return;
    event.preventDefault();
    appendRoutePoint(route, point);
  }
  function pointerUp(event: PointerEvent) {
    const pending = pendingTaps.get(event.pointerId);
    if (pending) {
      pendingTaps.delete(event.pointerId);
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      event.preventDefault();
      if (!pending.moved) {
        const point = canvasPoint(event);
        const selected = getSelectedShip();
        if (selected && distance(point, pending.start) <= TAP_THRESHOLD) {
          commitPoint(selected, point);
        }
      }
      return;
    }
    const route = routes.get(event.pointerId);
    if (!route) return;
    event.preventDefault();
    if (!route.moved && !route.draft.length && !route.targetDock && isShipSelectable(route.ship)) {
      selectShip(route.ship, true);
    } else if (route.draft.length || route.targetDock) {
      sound('endPath');
      if (selectedShipId === route.ship.id) clearSelection();
      callbacks.onStatus?.('');
    }
    routes.delete(event.pointerId);
    if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
  }
  function pointerCancel(event: PointerEvent) {
    routes.delete(event.pointerId);
    pendingTaps.delete(event.pointerId);
  }
  function keyDown(event: KeyboardEvent) {
    if (!running || gameOver || event.ctrlKey || event.metaKey || event.altKey) return;
    const key = event.key;
    if (key === ']' || key === 'n' || key === 'N') {
      event.preventDefault();
      cycleSelection(1);
    } else if (key === '[' || key === 'p' || key === 'P') {
      event.preventDefault();
      cycleSelection(-1);
    } else if (key === 'ArrowRight' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowUp') {
      event.preventDefault();
      const selected = getSelectedShip();
      if (!selected) {
        cycleSelection(key === 'ArrowRight' || key === 'ArrowDown' ? 1 : -1);
        return;
      }
      const step = event.shiftKey ? FINE_CURSOR_STEP : CURSOR_STEP;
      const base = routeCursor ?? routeAnchor(selected);
      const dx = key === 'ArrowRight' ? step : key === 'ArrowLeft' ? -step : 0;
      const dy = key === 'ArrowDown' ? step : key === 'ArrowUp' ? -step : 0;
      routeCursor = {
        x: clamp(base.x + dx, -24, level.width + 24),
        y: clamp(base.y + dy, -24, level.height + 24),
      };
    } else if (key === 'Backspace') {
      const selected = getSelectedShip();
      if (selected) {
        event.preventDefault();
        undoWaypoint(selected);
      }
    } else if (key === 'Escape') {
      if (selectedShipId !== null || routeCursor !== null) {
        event.preventDefault();
        clearSelection(true);
      }
    } else if (key >= '1' && key <= '9') {
      event.preventDefault();
      const selected = getSelectedShip();
      if (!selected) {
        callbacks.onStatus?.('Select a boat first with the arrow keys or N.');
        return;
      }
      const dockIndex = Number(key) - 1;
      const dock = level.docks[dockIndex];
      if (!dock) {
        callbacks.onStatus?.(`Dock ${dockIndex + 1} does not exist.`);
        return;
      }
      if (selected.cargo <= 0) {
        callbacks.onStatus?.('This boat is empty. Plot a route to a sea edge.');
        return;
      }
      appendDirectDockLeg(selected, dock, dockIndex + 1);
    } else if (key === 'Enter' || key === ' ') {
      event.preventDefault();
      const selected = getSelectedShip();
      if (!selected) {
        cycleSelection(1);
        return;
      }
      if (!routeCursor) {
        callbacks.onStatus?.('Use the arrow keys to aim a waypoint, or tap the harbor.');
        return;
      }
      commitPoint(selected, routeCursor);
    }
  }
  canvas.addEventListener('pointerdown', pointerDown);
  canvas.addEventListener('pointermove', pointerMove);
  canvas.addEventListener('pointerup', pointerUp);
  canvas.addEventListener('pointercancel', pointerCancel);
  canvas.addEventListener('keydown', keyDown);

  function snapshot(shiftId: string): ShiftSave | null {
    if (destroyed || gameOver) return null;
    const saved: ShiftSave = {
      version: 1, levelFingerprint: fingerprintLevel(assets.levelText), shiftId,
      score, nextId, elapsed, spawnIn: 0, lastWarning: 0,
      pressure: {...pressure}, activePacing: {...activePacing},
      ships: ships.map(ship => ({
        id: ship.id, x: ship.x, y: ship.y, angle: ship.angle, speed: ship.speed, size: ship.size,
        cargoType: ship.cargoType, cargo: ship.cargo, state: ship.state,
        ...(ship.cargoSlots ? {cargoSlots: [...ship.cargoSlots]} : {}),
        path: ship.path.map(point => ({...point})),
        dockIndex: ship.dock ? level.docks.indexOf(ship.dock) : null,
        targetDockIndex: ship.targetDock ? level.docks.indexOf(ship.targetDock) : null,
        unloadTime: ship.unloadTime, entered: ship.entered,
        ...(ship.spawnElapsed === undefined ? {} : {spawnElapsed: ship.spawnElapsed}),
        warning: ship.warning ?? false, warningTimer: ship.warningTimer ?? 0,
      })),
    };
    return isValidShiftSave(saved, saveLevelForAssets(assets.levelText)) ? saved : null;
  }
  function restore(saved: ShiftSave): boolean {
    if (destroyed || running || !saved.pressure || !saved.activePacing || !isValidShiftSave(saved, saveLevelForAssets(assets.levelText))) return false;
    // Validation happens before touching the active simulation. Restore canonical
    // dock references instead of copying circular ship/dock objects from JSON.
    const restored: Ship[] = saved.ships.map(ship => ({
      id: ship.id, x: ship.x, y: ship.y, angle: ship.angle, speed: ship.speed, size: ship.size,
      cargoType: ship.cargoType, cargo: ship.cargo, state: ship.state,
      ...(ship.cargoSlots ? {cargoSlots: [...ship.cargoSlots]} : {}),
      path: ship.path.map(point => ({...point})),
      dock: ship.dockIndex === null ? null : level.docks[ship.dockIndex],
      targetDock: ship.targetDockIndex === null ? null : level.docks[ship.targetDockIndex],
      unloadTime: ship.unloadTime, entered: ship.entered,
      ...(ship.spawnElapsed === undefined ? {} : {spawnElapsed: ship.spawnElapsed}),
      warning: ship.warning ?? false, warningTimer: ship.warningTimer ?? 0,
    }));
    for (const dock of level.docks) dock.occupant = null;
    for (const ship of restored) if ((ship.state === 'waiting' || ship.state === 'unloading') && ship.dock) ship.dock.occupant = ship.id;
    ships = restored;
    score = saved.score; nextId = saved.nextId; elapsed = saved.elapsed;
    pressure = {...saved.pressure};
    activePacing = {...saved.activePacing, maxSmall: saved.activePacing.maxSmall ?? initialPacing.maxSmall};
    routes.clear(); pendingTaps.clear(); clearSelection();
    wakes.clear(); routeFlash = null; gameOver = false; lastFrame = 0;
    updateScore(); render();
    return true;
  }

  function resume() {
    if (destroyed || running || gameOver) return;
    running = true;
    lastFrame = 0;
    animationFrame = requestAnimationFrame(frame);
  }
  function pause() {
    running = false;
    cancelAnimationFrame(animationFrame);
    lastFrame = 0;
    routes.clear();
    pendingTaps.clear();
  }
  reset();
  render();
  return {
    start: resume,
    pause,
    resume,
    restart() { pause(); reset(); render(); resume(); },
    setEffectsVolume(volume: number) { effectsVolume = clamp(volume, 0, 1); },
    setAutoDock(enabled: boolean) { autoDockEnabled = enabled; },
    setFastForward(enabled: boolean) { fastForwardEnabled = enabled; },
    snapshot,
    restore,
    destroy() {
      pause(); destroyed = true;
      wakes.clear();
      routeFlash = null;
      canvas.removeEventListener('pointerdown', pointerDown);
      canvas.removeEventListener('pointermove', pointerMove);
      canvas.removeEventListener('pointerup', pointerUp);
      canvas.removeEventListener('pointercancel', pointerCancel);
      canvas.removeEventListener('keydown', keyDown);
      clearSelection();
      for (const element of audio.values()) { element.pause(); element.removeAttribute('src'); }
      for (const url of audioUrls) URL.revokeObjectURL(url);
    },
  };
}
