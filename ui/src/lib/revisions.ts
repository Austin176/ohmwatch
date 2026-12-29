import { canonicalFindingConclusion } from './findingTiers.ts';
import { clearRecentPaths, computeScanDiff } from './workbenchCore.ts';
import type { ScanRecord } from '../types/workbench.ts';

const statsKey = 'ohmwatch.recentStats.v1';
type Stats = { path: string; name: string; at: string; fail: number; risk: number };

export function readStats(): Stats[] {
  try {
    const rows = JSON.parse(localStorage.getItem(statsKey) || '[]');
    if (Array.isArray(rows)) return rows.filter(r => typeof r?.path === 'string' &&
      typeof r.name === 'string' && Number.isFinite(Date.parse(r.at)) &&
      Number.isSafeInteger(r.fail) && Number.isSafeInteger(r.risk)).slice(0, 8);
  } catch { /* Storage may be unavailable. */ }
  return [];
}

export function rememberStats(paths: string[], scan: ScanRecord) {
  const [path, ...older] = paths;
  const stats = { path, name: scan.snapshot?.projectName || scan.projectId, at: scan.createdAt, fail: 0, risk: 0 };
  for (const f of scan.findings) {
    const status = canonicalFindingConclusion(f);
    if (status === 'FAIL') stats.fail++;
    if (status === 'RISK') stats.risk++;
  }
  try {
    localStorage.setItem(statsKey, JSON.stringify([stats, ...readStats().filter(s => older.includes(s.path))]));
  } catch { /* Keep the path menu usable when storage is full. */ }
}

export function clearRecentProjects() {
  try {
    clearRecentPaths();
    localStorage.removeItem(statsKey);
  } catch { /* Private browsing. */ }
}

export const isGerber = (path: string) => /\.zip$/i.test(path);
export const displayName = (value: string, en: boolean, fallback: string) =>
  en && /\p{Script=Han}/u.test(value) ? fallback : value;

type Snapshot = NonNullable<ScanRecord['snapshot']>;
type Structure = Map<string, string>;
function structure(snapshot?: Snapshot) {
  const parts: Structure = new Map();
  const nets: Structure = new Map();
  const boards = snapshot?.boards?.length ? snapshot.boards : snapshot ? [snapshot] : [];
  const multi = boards.length > 1;
  let partsComplete = boards.length > 0;
  let netsComplete = boards.length > 0;
  for (const board of boards) {
    const prefix = multi && 'boardId' in board ? board.boardId + ' / ' : '';
    if (!board.components) partsComplete = false;
    if (!board.nets) netsComplete = false;
    for (const c of board.components ?? []) {
      const key = prefix + c.designator;
      if (!c.designator || parts.has(key)) partsComplete = false;
      parts.set(key, [c.partNumber, c.lcscId, c.value || c.libraryValue, c.footprint].filter(Boolean).join(' · '));
    }
    for (const n of board.nets ?? []) {
      if (!n.name || nets.has(prefix + n.name)) netsComplete = false;
      nets.set(prefix + n.name, (n.pins ?? []).map(p => p.designator + '.' + p.pinNumber).sort().join(', '));
    }
  }
  return {
    scope: multi ? boards.map(b => 'boardId' in b ? b.boardId : '').sort().join('|') : '',
    parts: partsComplete ? parts : null,
    nets: netsComplete ? nets : null,
  };
}

// Keep a short session history without retaining full copper geometry or report assets.
export function captureRevision({ scanId, sourceHash, createdAt, findings, snapshot, projectId, projectPath }: ScanRecord) {
  return { scanId, sourceHash, createdAt, findings, projectId, projectPath, ...structure(snapshot) };
}
export type Revision = ReturnType<typeof captureRevision>;

function changes(a: Structure | null, b: Structure | null) {
  if (!a || !b) return null;
  return [...new Set([...a.keys(), ...b.keys()])].filter(k => a.get(k) !== b.get(k))
    .map(key => ({ key, before: a.get(key), after: b.get(key) }));
}

export function compareRevisions(a: Revision, scan: ScanRecord) {
  const b = structure(scan.snapshot);
  const diff = computeScanDiff(a, scan) ?? {
    remaining: scan.findings, fixed: [], added: [], changed: [], waived: [], unverified: [],
  };
  const comparable = a.scope === b.scope;
  return {
    ...diff,
    parts: comparable ? changes(a.parts, b.parts) : null,
    nets: comparable ? changes(a.nets, b.nets) : null,
  };
}
