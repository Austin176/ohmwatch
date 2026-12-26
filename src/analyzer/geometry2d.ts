// SPDX-License-Identifier: AGPL-3.0-only

const EPS = 1e-4;
const CELL_BIAS = 0x200000;
const CELL_STRIDE = 0x400000;

export class GeometryBudgetError extends Error {}

/**
 * Flat typed-array 2D uniform spatial hash grid: zero Map / JS-array allocations in hot loops.
 */
export class SpatialGrid2D {
  readonly invCell: number;
  private mask: number;
  private bucketKey: Float64Array;
  private bucketHead: Int32Array;
  private usedSlots = 0;
  private entryId: Int32Array;
  private entryNext: Int32Array;
  private entryCount = 0;
  private readonly overflow: number[] = [];
  private readonly visited: Int32Array;
  private stamp = 0;

  private work = 0;

  private charge(cost: number) {
    this.work += cost;
    if (this.work > 12_000_000) throw new GeometryBudgetError('Spatial query budget exceeded');
  }

  private largeBox(x0: number, y0: number, x1: number, y1: number) {
    if (![x0, y0, x1, y1].every(Number.isSafeInteger) || x1 < x0 || y1 < y0)
      throw new GeometryBudgetError('Invalid spatial bounds');
    const cells = (x1 - x0 + 1) * (y1 - y0 + 1);
    const large = cells > 4096 || x0 < -CELL_BIAS || y0 < -CELL_BIAS || x1 >= CELL_BIAS || y1 >= CELL_BIAS;
    this.charge(large ? 1 : cells);
    return large;
  }

  constructor(cellSize: number, capacity: number) {
    if (!Number.isFinite(cellSize) || !Number.isSafeInteger(capacity) || capacity < 0 || capacity > 2_000_000)
      throw new GeometryBudgetError('Invalid grid size');
    this.invCell = 1 / Math.max(0.25, cellSize);
    let sz = 64;
    const target = Math.max(64, capacity * 4);
    while (sz < target) sz <<= 1;
    this.mask = sz - 1;
    this.bucketKey = new Float64Array(sz).fill(-1);
    this.bucketHead = new Int32Array(sz).fill(-1);
    const initEntries = Math.max(64, capacity * 2);
    this.entryId = new Int32Array(initEntries);
    this.entryNext = new Int32Array(initEntries);
    this.visited = new Int32Array(Math.max(1, capacity));
  }

  private rehash(): void {
    const oldKeys = this.bucketKey;
    const oldHeads = this.bucketHead;
    const newSz = oldKeys.length * 2;
    const newMask = newSz - 1;
    const newKeys = new Float64Array(newSz).fill(-1);
    const newHeads = new Int32Array(newSz).fill(-1);
    for (let i = 0; i < oldKeys.length; i++) {
      const k = oldKeys[i];
      if (k === -1) continue;
      const cy = (k % CELL_STRIDE) - CELL_BIAS;
      const cx = Math.floor(k / CELL_STRIDE) - CELL_BIAS;
      let slot = ((Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663)) >>> 0) & newMask;
      while (newKeys[slot] !== -1) slot = (slot + 1) & newMask;
      newKeys[slot] = k;
      newHeads[slot] = oldHeads[i];
    }
    this.bucketKey = newKeys;
    this.bucketHead = newHeads;
    this.mask = newMask;
  }

  private pushEntry(slot: number, id: number): void {
    const idx = this.entryCount++;
    if (idx >= this.entryId.length) {
      const nextId = new Int32Array(this.entryId.length * 2);
      nextId.set(this.entryId);
      this.entryId = nextId;
      const nextPtr = new Int32Array(this.entryNext.length * 2);
      nextPtr.set(this.entryNext);
      this.entryNext = nextPtr;
    }
    this.entryId[idx] = id;
    this.entryNext[idx] = this.bucketHead[slot];
    this.bucketHead[slot] = idx;
  }

  private findOrCreateSlot(cx: number, cy: number): number {
    if (this.usedSlots * 2 >= this.bucketKey.length) this.rehash();
    const key = (cx + CELL_BIAS) * CELL_STRIDE + (cy + CELL_BIAS);
    let slot = ((Math.imul(cx, 73856093) ^ Math.imul(cy, 19349663)) >>> 0) & this.mask;
    while (true) {
      const k = this.bucketKey[slot];
      if (k === key) return slot;
      if (k === -1) {
        this.bucketKey[slot] = key;
        this.usedSlots++;
        return slot;
      }
      slot = (slot + 1) & this.mask;
    }
  }

  insert(id: number, minX: number, minY: number, maxX: number, maxY: number): void {
    const x0 = Math.floor(minX * this.invCell);
    const y0 = Math.floor(minY * this.invCell);
    const x1 = Math.floor(maxX * this.invCell);
    const y1 = Math.floor(maxY * this.invCell);
    if (!Number.isSafeInteger(id) || id < 0 || id >= this.visited.length) throw new GeometryBudgetError('Invalid grid id');
    if (this.largeBox(x0, y0, x1, y1) || this.entryCount >= 2_000_000) {
      this.overflow.push(id);
      return;
    }
    for (let cx = x0; cx <= x1; cx++) {
      for (let cy = y0; cy <= y1; cy++) {
        this.pushEntry(this.findOrCreateSlot(cx, cy), id);
      }
    }
  }

  query(minX: number, minY: number, maxX: number, maxY: number, visit: (id: number) => boolean | void): void {
    const x0 = Math.floor(minX * this.invCell);
    const y0 = Math.floor(minY * this.invCell);
    const x1 = Math.floor(maxX * this.invCell);
    const y1 = Math.floor(maxY * this.invCell);
    const large = this.largeBox(x0, y0, x1, y1);
    this.charge(this.overflow.length + (large ? this.entryCount : 0));
    const s = ++this.stamp;
    const vis = this.visited;
    const ov = this.overflow;
    for (let i = 0; i < ov.length; i++) {
      const id = ov[i];
      if (vis[id] !== s) {
        vis[id] = s;
        if (visit(id) === true) return;
      }
    }
    if (large) {
      for (let i = 0; i < this.entryCount; i++) {
        const id = this.entryId[i];
        if (vis[id] === s) continue;
        vis[id] = s;
        if (visit(id) === true) return;
      }
      return;
    }
    const keys = this.bucketKey;
    const heads = this.bucketHead;
    const ids = this.entryId;
    const nexts = this.entryNext;
    const mask = this.mask;
    for (let cx = x0; cx <= x1; cx++) {
      const h1 = Math.imul(cx, 73856093);
      const bx = (cx + CELL_BIAS) * CELL_STRIDE;
      for (let cy = y0; cy <= y1; cy++) {
        const key = bx + (cy + CELL_BIAS);
        let slot = ((h1 ^ Math.imul(cy, 19349663)) >>> 0) & mask;
        while (true) {
          const k = keys[slot];
          if (k === -1) break;
          if (k === key) {
            let cur = heads[slot];
            while (cur !== -1) {
              this.charge(1);
              const id = ids[cur];
              if (vis[id] !== s) {
                vis[id] = s;
                if (visit(id) === true) return;
              }
              cur = nexts[cur];
            }
            break;
          }
          slot = (slot + 1) & mask;
        }
      }
    }
  }
}

export function pointToSegmentDist(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 <= 1e-12) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function segmentsIntersect(
  ax1: number, ay1: number, ax2: number, ay2: number,
  bx1: number, by1: number, bx2: number, by2: number,
  eps = EPS,
): boolean {
  const orient = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    (qy - py) * (rx - qx) - (qx - px) * (ry - qy);
  const onSeg = (px: number, py: number, qx: number, qy: number, rx: number, ry: number) =>
    qx <= Math.max(px, rx) + eps && qx >= Math.min(px, rx) - eps &&
    qy <= Math.max(py, ry) + eps && qy >= Math.min(py, ry) - eps;

  const o1 = orient(ax1, ay1, ax2, ay2, bx1, by1);
  const o2 = orient(ax1, ay1, ax2, ay2, bx2, by2);
  const o3 = orient(bx1, by1, bx2, by2, ax1, ay1);
  const o4 = orient(bx1, by1, bx2, by2, ax2, ay2);
  if (((o1 > eps && o2 < -eps) || (o1 < -eps && o2 > eps)) && ((o3 > eps && o4 < -eps) || (o3 < -eps && o4 > eps))) {
    return true;
  }
  return (
    (Math.abs(o1) <= eps && onSeg(ax1, ay1, bx1, by1, ax2, ay2)) ||
    (Math.abs(o2) <= eps && onSeg(ax1, ay1, bx2, by2, ax2, ay2)) ||
    (Math.abs(o3) <= eps && onSeg(bx1, by1, ax1, ay1, bx2, by2)) ||
    (Math.abs(o4) <= eps && onSeg(bx1, by1, ax2, ay2, bx2, by2))
  );
}

export function segmentCoordsDist(
  ax1: number, ay1: number, ax2: number, ay2: number,
  bx1: number, by1: number, bx2: number, by2: number,
): number {
  if (segmentsIntersect(ax1, ay1, ax2, ay2, bx1, by1, bx2, by2)) return 0;
  return Math.min(
    pointToSegmentDist(ax1, ay1, bx1, by1, bx2, by2),
    pointToSegmentDist(ax2, ay2, bx1, by1, bx2, by2),
    pointToSegmentDist(bx1, by1, ax1, ay1, ax2, ay2),
    pointToSegmentDist(bx2, by2, ax1, ay1, ax2, ay2),
  );
}
