import { sampleNativeCurve } from './curves';

export type RoutePoint = { x: number; y: number };
export type RouteDock = RoutePoint & { angle: number };

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const distance = (a: RoutePoint, b: RoutePoint) => Math.hypot(a.x - b.x, a.y - b.y);

/** Point-in-polygon ray-casting test used for level.land polygons. */
export function insidePolygon(p: RoutePoint, polygon: RoutePoint[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const a = polygon[i], b = polygon[j];
    if ((a.y > p.y) !== (b.y > p.y) && p.x < (b.x - a.x) * (p.y - a.y) / (b.y - a.y) + a.x) inside = !inside;
  }
  return inside;
}

/** Closest shoreline point, used to distinguish a dock departure from a
 * gesture that starts on the boundary and heads into land. */
export function nearestShore(point: RoutePoint, polygon: RoutePoint[]): { point: RoutePoint; distanceSquared: number } {
  let nearest = { point: polygon[0], distanceSquared: Infinity };
  for (let i = 0; i < polygon.length; i++) {
    const a = polygon[i], b = polygon[(i + 1) % polygon.length];
    const dx = b.x - a.x, dy = b.y - a.y, lengthSquared = dx * dx + dy * dy;
    if (lengthSquared < 1e-18) continue;
    const t = clamp(((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSquared, 0, 1);
    const closest = { x: a.x + t * dx, y: a.y + t * dy };
    const distanceSquared = (point.x - closest.x) ** 2 + (point.y - closest.y) ** 2;
    if (distanceSquared < nearest.distanceSquared) nearest = { point: closest, distanceSquared };
  }
  return nearest;
}

/** Clip a route segment to the first shoreline it crosses. */
export function clipSegment(start: RoutePoint, end: RoutePoint, polygons: RoutePoint[][]): RoutePoint | null {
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
      const probe = { x: start.x + rx / length * 1e-4, y: start.y + ry / length * 1e-4 };
      if (insidePolygon(probe, polygon) && nearestShore(probe, polygon).distanceSquared >= 1e-12) return { ...start };
    } else if (startsInside) {
      // A previously saved boat can already be inside land. Permit it to head
      // toward the nearest shore, but never farther into the polygon.
      const toShore = { x: nearest.point.x - start.x, y: nearest.point.y - start.y };
      if (rx * toShore.x + ry * toShore.y <= 0) return { ...start };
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
  return Number.isFinite(earliest) ? { x: start.x + rx * earliest, y: start.y + ry * earliest } : null;
}

export function dockApproachPoint(dock: RouteDock, offset: number): RoutePoint {
  const angle = -dock.angle * Math.PI / 180;
  return { x: dock.x - Math.cos(angle) * offset, y: dock.y - Math.sin(angle) * offset };
}

export function isPointInLand(point: RoutePoint, land: RoutePoint[][]): boolean {
  return land.some(polygon => insidePolygon(point, polygon));
}

function minShoreDistance(point: RoutePoint, land: RoutePoint[][]): number {
  let minSq = Infinity;
  for (const polygon of land) {
    const dSq = nearestShore(point, polygon).distanceSquared;
    if (dSq < minSq) minSq = dSq;
  }
  return Math.sqrt(minSq);
}

export interface NavigationGrid {
  readonly width: number;
  readonly height: number;
  readonly cellSize: number;
  readonly cols: number;
  readonly rows: number;
  readonly land: RoutePoint[][];
  readonly walkable: Uint8Array;
  readonly penalty: Float32Array;
}

/**
 * Precomputes a static water navigation grid from level.land polygons.
 * Cells inside land are blocked; cells near shorelines carry a soft clearance
 * penalty so auto-routed boats keep a comfortable berth around islands.
 */
export function createNavigationGrid(
  width: number,
  height: number,
  land: RoutePoint[][],
  cellSize = 16,
): NavigationGrid {
  const cols = Math.max(1, Math.ceil(width / cellSize));
  const rows = Math.max(1, Math.ceil(height / cellSize));
  const walkable = new Uint8Array(cols * rows);
  const penalty = new Float32Array(cols * rows);

  for (let row = 0; row < rows; row++) {
    const y = Math.min(height - 1, row * cellSize + cellSize / 2);
    for (let col = 0; col < cols; col++) {
      const x = Math.min(width - 1, col * cellSize + cellSize / 2);
      const idx = row * cols + col;
      const point = { x, y };
      if (isPointInLand(point, land)) {
        walkable[idx] = 0;
        continue;
      }
      const shoreDist = minShoreDistance(point, land);
      if (shoreDist < 2) {
        walkable[idx] = 0;
        continue;
      }
      walkable[idx] = 1;
      // Prefer open water over hugging shorelines, while still allowing narrow passages.
      penalty[idx] = shoreDist < 16 ? (16 - shoreDist) * 1.5 : 0;
    }
  }
  return { width, height, cellSize, cols, rows, land, walkable, penalty };
}

function cellCenter(grid: NavigationGrid, col: number, row: number): RoutePoint {
  return {
    x: Math.min(grid.width - 1, col * grid.cellSize + grid.cellSize / 2),
    y: Math.min(grid.height - 1, row * grid.cellSize + grid.cellSize / 2),
  };
}

function nearestReachableCell(grid: NavigationGrid, point: RoutePoint): number {
  const baseCol = clamp(Math.floor(point.x / grid.cellSize), 0, grid.cols - 1);
  const baseRow = clamp(Math.floor(point.y / grid.cellSize), 0, grid.rows - 1);
  let bestIdx = -1;
  let bestDist = Infinity;
  const maxRadius = Math.max(grid.cols, grid.rows);

  for (let radius = 0; radius <= maxRadius; radius++) {
    const minRow = Math.max(0, baseRow - radius);
    const maxRow = Math.min(grid.rows - 1, baseRow + radius);
    const minCol = Math.max(0, baseCol - radius);
    const maxCol = Math.min(grid.cols - 1, baseCol + radius);
    for (let row = minRow; row <= maxRow; row++) {
      for (let col = minCol; col <= maxCol; col++) {
        if (radius > 0 && row > minRow && row < maxRow && col > minCol && col < maxCol) continue;
        const idx = row * grid.cols + col;
        if (!grid.walkable[idx]) continue;
        const center = cellCenter(grid, col, row);
        const d = distance(point, center);
        if (d >= bestDist) continue;
        if (clipSegment(point, center, grid.land)) continue;
        bestDist = d;
        bestIdx = idx;
      }
    }
    if (bestIdx !== -1) return bestIdx;
  }
  return -1;
}

function smoothWaypoints(points: RoutePoint[], land: RoutePoint[][]): RoutePoint[] {
  if (points.length <= 2) return points;
  const result: RoutePoint[] = [points[0]];
  let current = 0;
  while (current < points.length - 1) {
    let farthest = current + 1;
    for (let candidate = points.length - 1; candidate > current + 1; candidate--) {
      if (!clipSegment(points[current], points[candidate], land)) {
        farthest = candidate;
        break;
      }
    }
    result.push(points[farthest]);
    current = farthest;
  }
  return result;
}

const NEIGHBORS: readonly [number, number, number][] = [
  [1, 0, 1], [-1, 0, 1], [0, 1, 1], [0, -1, 1],
  [1, 1, Math.SQRT2], [1, -1, Math.SQRT2], [-1, 1, Math.SQRT2], [-1, -1, Math.SQRT2],
];

/**
 * Computes a shoreline-safe water path from `start` to `goal` (excluding `start`,
 * including `goal`). Returns null if no clear water path exists.
 */
export function findWaterPath(
  grid: NavigationGrid,
  start: RoutePoint,
  goal: RoutePoint,
): RoutePoint[] | null {
  if (distance(start, goal) < 1e-6) return [];
  if (!clipSegment(start, goal, grid.land)) return [{ x: goal.x, y: goal.y }];

  const startIdx = nearestReachableCell(grid, start);
  const goalIdx = nearestReachableCell(grid, goal);
  if (startIdx === -1 || goalIdx === -1) return null;

  const total = grid.cols * grid.rows;
  const gScore = new Float64Array(total).fill(Infinity);
  const fScore = new Float64Array(total).fill(Infinity);
  const cameFrom = new Int32Array(total).fill(-1);
  const closed = new Uint8Array(total);
  const inOpen = new Uint8Array(total);

  // Simple binary min-heap on fScore for fast A* expansion.
  const heap: number[] = [];
  const pushHeap = (node: number) => {
    heap.push(node);
    let i = heap.length - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (fScore[heap[parent]] <= fScore[heap[i]]) break;
      const tmp = heap[parent]; heap[parent] = heap[i]; heap[i] = tmp;
      i = parent;
    }
  };
  const popHeap = (): number => {
    const top = heap[0];
    const last = heap.pop()!;
    if (heap.length) {
      heap[0] = last;
      let i = 0;
      while (true) {
        const left = i * 2 + 1;
        const right = left + 1;
        let smallest = i;
        if (left < heap.length && fScore[heap[left]] < fScore[heap[smallest]]) smallest = left;
        if (right < heap.length && fScore[heap[right]] < fScore[heap[smallest]]) smallest = right;
        if (smallest === i) break;
        const tmp = heap[i]; heap[i] = heap[smallest]; heap[smallest] = tmp;
        i = smallest;
      }
    }
    return top;
  };

  const goalCol = goalIdx % grid.cols;
  const goalRow = Math.floor(goalIdx / grid.cols);
  const heuristic = (col: number, row: number) => Math.hypot(col - goalCol, row - goalRow) * grid.cellSize;

  gScore[startIdx] = 0;
  fScore[startIdx] = heuristic(startIdx % grid.cols, Math.floor(startIdx / grid.cols));
  inOpen[startIdx] = 1;
  pushHeap(startIdx);

  let found = false;
  while (heap.length) {
    const current = popHeap();
    if (closed[current]) continue;
    if (current === goalIdx) { found = true; break; }
    closed[current] = 1;

    const col = current % grid.cols;
    const row = Math.floor(current / grid.cols);
    const currentPoint = cellCenter(grid, col, row);

    for (const [dc, dr, stepScale] of NEIGHBORS) {
      const nc = col + dc;
      const nr = row + dr;
      if (nc < 0 || nc >= grid.cols || nr < 0 || nr >= grid.rows) continue;
      const next = nr * grid.cols + nc;
      if (closed[next] || !grid.walkable[next]) continue;
      // Prevent diagonal corner cutting across blocked cells.
      if (dc !== 0 && dr !== 0) {
        if (!grid.walkable[row * grid.cols + nc] || !grid.walkable[nr * grid.cols + col]) continue;
      }
      const nextPoint = cellCenter(grid, nc, nr);
      if (clipSegment(currentPoint, nextPoint, grid.land)) continue;

      const tentative = gScore[current] + stepScale * grid.cellSize + grid.penalty[next];
      if (tentative < gScore[next]) {
        cameFrom[next] = current;
        gScore[next] = tentative;
        fScore[next] = tentative + heuristic(nc, nr);
        inOpen[next] = 1;
        pushHeap(next);
      }
    }
  }

  if (!found) return null;

  const raw: RoutePoint[] = [];
  let cursor = goalIdx;
  while (cursor !== -1) {
    raw.push(cellCenter(grid, cursor % grid.cols, Math.floor(cursor / grid.cols)));
    cursor = cameFrom[cursor];
  }
  raw.reverse();
  const full = [{ x: start.x, y: start.y }, ...raw, { x: goal.x, y: goal.y }];
  const smoothed = smoothWaypoints(full, grid.land);
  return smoothed.slice(1);
}

function validateRouteSegments(
  start: RoutePoint,
  points: RoutePoint[],
  land: RoutePoint[][],
  allowDockEnd?: RoutePoint,
): boolean {
  let prev = start;
  for (let i = 0; i < points.length; i++) {
    const next = points[i];
    const clipped = clipSegment(prev, next, land);
    if (clipped) {
      if (!(allowDockEnd && i === points.length - 1 && distance(clipped, allowDockEnd) < 1e-7)) {
        return false;
      }
    }
    prev = next;
  }
  return true;
}

function findDeparturePoint(grid: NavigationGrid, start: RoutePoint, departingDock: RouteDock): RoutePoint | null {
  for (const offset of [22, 16, 10]) {
    const candidate = dockApproachPoint(departingDock, offset);
    if (
      candidate.x >= 0 && candidate.x <= grid.width &&
      candidate.y >= 0 && candidate.y <= grid.height &&
      !isPointInLand(candidate, grid.land) &&
      !clipSegment(start, candidate, grid.land)
    ) {
      return candidate;
    }
  }
  return null;
}

function unitVector(v: RoutePoint, fallback: RoutePoint): RoutePoint {
  const len = Math.hypot(v.x, v.y);
  return len > 1e-9 ? { x: v.x / len, y: v.y / len } : fallback;
}

/**
 * Builds a complete shoreline-safe route from a ship (optionally departing a berth
 * and/or passing through an open-water detour) to a matching dock, finishing
 * through `sampleNativeCurve` into the size-specific dock approach and berth center.
 */
export function buildDockRoute(
  grid: NavigationGrid,
  start: RoutePoint,
  startAngle: number,
  shipSize: number,
  targetDock: RouteDock,
  detour?: RoutePoint | null,
  departingDock?: RouteDock | null,
): RoutePoint[] | null {
  const prefix: RoutePoint[] = [];
  let cursor = { x: start.x, y: start.y };
  let heading = { x: Math.cos(startAngle), y: Math.sin(startAngle) };

  if (departingDock) {
    const dep = findDeparturePoint(grid, cursor, departingDock);
    if (!dep) return null;
    prefix.push(dep);
    heading = unitVector({ x: dep.x - cursor.x, y: dep.y - cursor.y }, heading);
    cursor = dep;
  }

  if (detour) {
    if (isPointInLand(detour, grid.land)) return null;
    const toDetour = findWaterPath(grid, cursor, detour);
    if (!toDetour) return null;
    for (const pt of toDetour) {
      if (distance(cursor, pt) > 1e-6) {
        heading = unitVector({ x: pt.x - cursor.x, y: pt.y - cursor.y }, heading);
        prefix.push(pt);
        cursor = pt;
      }
    }
  }

  const dockAngle = -targetDock.angle * Math.PI / 180;
  const dockDir = { x: Math.cos(dockAngle), y: Math.sin(dockAngle) };
  const approachOffset = [2, 5, 10][shipSize] ?? 2;
  const approach = dockApproachPoint(targetDock, approachOffset);

  // Try staging points in front of the dock along its approach axis so the
  // final sampleNativeCurve sweeps cleanly into the berth without touching land.
  const stagingOffsets = [32, 24, 18, 12];
  for (const stagingOffset of stagingOffsets) {
    const staging = dockApproachPoint(targetDock, stagingOffset);
    if (
      staging.x < 0 || staging.x > grid.width ||
      staging.y < 0 || staging.y > grid.height ||
      isPointInLand(staging, grid.land)
    ) {
      continue;
    }

    const bodyPath = findWaterPath(grid, cursor, staging);
    if (!bodyPath) continue;

    const preCurve = [...prefix, ...bodyPath];
    const curveStart = preCurve.at(-1) ?? start;
    const beforeCurve = preCurve.length >= 2 ? preCurve[preCurve.length - 2] : (preCurve.length === 1 ? start : null);
    const naturalDir = beforeCurve
      ? unitVector({ x: curveStart.x - beforeCurve.x, y: curveStart.y - beforeCurve.y }, heading)
      : heading;

    // First try curving with natural arrival tangent; fall back to aligned dock tangent if that clips land.
    for (const startDir of [naturalDir, dockDir]) {
      const curve = [
        ...sampleNativeCurve(curveStart, startDir, approach, dockDir),
        { x: targetDock.x, y: targetDock.y },
      ];
      const fullRoute = [...preCurve, ...curve];
      if (validateRouteSegments(start, fullRoute, grid.land, targetDock)) {
        return fullRoute;
      }
    }
  }

  // Fallback for ships already sitting very close to the dock approach.
  const directCurve = [
    ...sampleNativeCurve(cursor, heading, approach, dockDir),
    { x: targetDock.x, y: targetDock.y },
  ];
  const directRoute = [...prefix, ...directCurve];
  if (validateRouteSegments(start, directRoute, grid.land, targetDock)) {
    return directRoute;
  }

  return null;
}

function projectToSeaEdge(grid: NavigationGrid, point: RoutePoint): { inner: RoutePoint; exit: RoutePoint } {
  const distLeft = point.x;
  const distRight = grid.width - point.x;
  const distTop = point.y;
  const distBottom = grid.height - point.y;
  const minDist = Math.min(distLeft, distRight, distTop, distBottom);
  const clampedX = clamp(point.x, 8, grid.width - 8);
  const clampedY = clamp(point.y, 8, grid.height - 8);
  const beyond = 20;

  if (minDist === distLeft) {
    return { inner: { x: 8, y: clampedY }, exit: { x: -beyond, y: clampedY } };
  }
  if (minDist === distRight) {
    return { inner: { x: grid.width - 8, y: clampedY }, exit: { x: grid.width + beyond, y: clampedY } };
  }
  if (minDist === distTop) {
    return { inner: { x: clampedX, y: 8 }, exit: { x: clampedX, y: -beyond } };
  }
  return { inner: { x: clampedX, y: grid.height - 8 }, exit: { x: clampedX, y: grid.height + beyond } };
}

function routeLength(start: RoutePoint, points: RoutePoint[]): number {
  let total = 0;
  let prev = start;
  for (const pt of points) {
    total += distance(prev, pt);
    prev = pt;
  }
  return total;
}

/**
 * Builds a shoreline-safe sea-exit route for an unloaded boat that ends beyond
 * the 15-unit edge threshold checked in `routeIsValid`.
 */
export function buildSeaExitRoute(
  grid: NavigationGrid,
  start: RoutePoint,
  targetEdgePoint?: RoutePoint | null,
  detour?: RoutePoint | null,
  departingDock?: RouteDock | null,
): RoutePoint[] | null {
  const prefix: RoutePoint[] = [];
  let cursor = { x: start.x, y: start.y };

  if (departingDock) {
    const dep = findDeparturePoint(grid, cursor, departingDock);
    if (!dep) return null;
    prefix.push(dep);
    cursor = dep;
  }

  if (detour) {
    if (isPointInLand(detour, grid.land)) return null;
    const toDetour = findWaterPath(grid, cursor, detour);
    if (!toDetour) return null;
    for (const pt of toDetour) {
      if (distance(cursor, pt) > 1e-6) {
        prefix.push(pt);
        cursor = pt;
      }
    }
  }

  const tryCandidate = (inner: RoutePoint, exit: RoutePoint): RoutePoint[] | null => {
    if (isPointInLand(inner, grid.land) || clipSegment(inner, exit, grid.land)) return null;
    const body = findWaterPath(grid, cursor, inner);
    if (!body) return null;
    const full = [...prefix, ...body, exit];
    return validateRouteSegments(start, full, grid.land) ? full : null;
  };

  if (targetEdgePoint) {
    const projected = projectToSeaEdge(grid, targetEdgePoint);
    const exact = tryCandidate(projected.inner, projected.exit);
    if (exact) return exact;
    // If the exact clicked edge point is covered by land, search nearby along that same edge.
    const isHorizontal = projected.exit.y < 0 || projected.exit.y > grid.height;
    for (let offset = 24; offset <= 160; offset += 24) {
      for (const sign of [-1, 1]) {
        const altInner = isHorizontal
          ? { x: clamp(projected.inner.x + sign * offset, 8, grid.width - 8), y: projected.inner.y }
          : { x: projected.inner.x, y: clamp(projected.inner.y + sign * offset, 8, grid.height - 8) };
        const altExit = isHorizontal
          ? { x: altInner.x, y: projected.exit.y }
          : { x: projected.exit.x, y: altInner.y };
        const alt = tryCandidate(altInner, altExit);
        if (alt) return alt;
      }
    }
    return null;
  }

  // Automatic nearest clear sea-exit: check direct projections onto all four edges
  // plus sampled openings around the perimeter in case direct projections hit land.
  const candidates: { inner: RoutePoint; exit: RoutePoint }[] = [
    { inner: { x: 8, y: clamp(cursor.y, 8, grid.height - 8) }, exit: { x: -20, y: clamp(cursor.y, 8, grid.height - 8) } },
    { inner: { x: grid.width - 8, y: clamp(cursor.y, 8, grid.height - 8) }, exit: { x: grid.width + 20, y: clamp(cursor.y, 8, grid.height - 8) } },
    { inner: { x: clamp(cursor.x, 8, grid.width - 8), y: 8 }, exit: { x: clamp(cursor.x, 8, grid.width - 8), y: -20 } },
    { inner: { x: clamp(cursor.x, 8, grid.width - 8), y: grid.height - 8 }, exit: { x: clamp(cursor.x, 8, grid.width - 8), y: grid.height + 20 } },
  ];

  const steps = 6;
  for (let i = 1; i < steps; i++) {
    const x = Math.round(grid.width * i / steps);
    const y = Math.round(grid.height * i / steps);
    candidates.push(
      { inner: { x, y: 8 }, exit: { x, y: -20 } },
      { inner: { x, y: grid.height - 8 }, exit: { x, y: grid.height + 20 } },
      { inner: { x: 8, y }, exit: { x: -20, y } },
      { inner: { x: grid.width - 8, y }, exit: { x: grid.width + 20, y } },
    );
  }

  let bestRoute: RoutePoint[] | null = null;
  let bestLen = Infinity;
  for (const candidate of candidates) {
    const route = tryCandidate(candidate.inner, candidate.exit);
    if (!route) continue;
    const len = routeLength(start, route);
    if (len < bestLen) {
      bestLen = len;
      bestRoute = route;
    }
  }
  return bestRoute;
}

/**
 * Returns sample open-water sea exit marker positions along the four edges
 * for visual highlighting when an empty ship is selected.
 */
export function seaExitMarkers(grid: NavigationGrid): { point: RoutePoint; angle: number }[] {
  const markers: { point: RoutePoint; angle: number }[] = [];
  const candidates: { point: RoutePoint; exit: RoutePoint; angle: number }[] = [
    { point: { x: grid.width / 2, y: 20 }, exit: { x: grid.width / 2, y: -20 }, angle: -Math.PI / 2 },
    { point: { x: grid.width / 2, y: grid.height - 20 }, exit: { x: grid.width / 2, y: grid.height + 20 }, angle: Math.PI / 2 },
    { point: { x: 20, y: grid.height / 2 }, exit: { x: -20, y: grid.height / 2 }, angle: Math.PI },
    { point: { x: grid.width - 20, y: grid.height / 2 }, exit: { x: grid.width + 20, y: grid.height / 2 }, angle: 0 },
  ];
  for (const c of candidates) {
    if (!isPointInLand(c.point, grid.land) && !clipSegment(c.point, c.exit, grid.land)) {
      markers.push({ point: c.point, angle: c.angle });
    }
  }
  return markers;
}
