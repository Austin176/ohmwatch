// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';

const tolerance = 0.001;

function within(a: number, b: number, angular = false): boolean {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const delta = Math.abs(a - b);
  const distance = angular ? Math.min(delta % 360, 360 - delta % 360) : delta;
  return distance <= tolerance + Number.EPSILON * Math.max(1, Math.abs(a), Math.abs(b));
}

// Compare vector paths recursively, including vertices, cutouts, slots and drill dimensions.
// Numeric layer IDs and all categorical fields are exact. Angles are in degrees.
function equalGeometry(a: unknown, b: unknown, key = ''): boolean {
  if (typeof a === 'number' && typeof b === 'number')
    return key === 'layer' ? a === b : within(a, b, key.endsWith('Deg'));
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return a === b;
  if (Array.isArray(a) || Array.isArray(b))
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => equalGeometry(x, b[i]));
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  return [...new Set([...Object.keys(left), ...Object.keys(right)])].every(k => equalGeometry(left[k], right[k], k));
}

function ordered<T extends { designator: string; uniqueId?: string; pinNumber?: string; id?: string }>(items: T[] = []) {
  const key = (item: T) => JSON.stringify([item.uniqueId || item.designator, item.pinNumber, item.id]);
  return [...items].sort((a, b) => key(a).localeCompare(key(b)));
}

export function poseDriftRegressions(before: ProjectSnapshot, after: ProjectSnapshot): string[] {
  // No current schematic operation grants permission to move even its target footprint.
  const geometry = (s: ProjectSnapshot) => ({
    COMPONENT: ordered(s.pcbComponents),
    PAD: [ordered(s.pcbPads), ordered(s.pcbPadDrills)],
    OUTLINE: [s.pcbBoardOutlineMil, s.pcbOutlinePaths ?? [], s.pcbRoundCutouts ?? []],
  });
  const a = geometry(before), b = geometry(after);
  return (Object.keys(a) as (keyof typeof a)[]).filter(k => !equalGeometry(a[k], b[k]))
    .map(k => `PCB_${k}_DRIFT: 几何或标识变化超出许可（线性容差 0.001 mil，角度容差 0.001°），请检查原始 PCB。`);
}
