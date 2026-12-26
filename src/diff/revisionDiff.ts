// SPDX-License-Identifier: AGPL-3.0-only
import { combinedTables } from '../collector/externalTables.ts';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import {
  isBidirectionalTvsOrSuppressor,
  isCapacitor,
  isFuse,
  isIcOrActive,
  isInductorOrBead,
  isPopulated,
  isResistor,
  isTwoPinDiode,
} from '../analyzer/componentClassifiers.ts';
import {
  CORE_POWER_PIN_RE,
  I2C_NET_RE,
  isGroundNet,
  isPositivePowerRailNet,
  parseCapacitanceUf,
  parseResistanceOhms,
  parseVoltageFromNetName,
  POSITIVE_POWER_PIN_RE,
} from '../analyzer/netParsers.ts';
import { runDeterministicAuditWithCoverage } from '../analyzer/rules.ts';
import type { AuditCoverage, AuditFinding, Severity } from '../analyzer/types.ts';
import type { CheckConclusion, ReviewStage } from '../analyzer/ruleContract.ts';
import { collectSnapshotFromProject, isSupportedArchivePath } from '../collector/eproImporter.ts';
import type {
  PcbComponentPlacement,
  PcbCopperAreaSummary,
  PcbNetTraceSummary,
  ProjectComponent,
  ProjectSnapshot,
} from '../collector/lcedaCollector.ts';
import { collectOfflineSnapshotFromProject } from '../collector/offlineEdaParser.ts';
import { loadEffectiveBoardPolicy, type BoardPolicy, type PolicyWaiver, type WaivedFindingRecord } from '../policy/boardPolicy.ts';
import { computeDirectoryHash, computeFileHash } from '../security/integrity.ts';
import type {
  BoardAlignmentInfo,
  BoardRevisionDiff,
  ComponentDiffSummary,
  ComponentModification,
  DiffTargetsOptions,
  FieldChange,
  FindingDiffClassification,
  HighRiskChange,
  NetDiffSummary,
  NetModification,
  PcbNetTraceChange,
  PcbPlacementChange,
  PcbRevisionDiff,
  PinRewiringChange,
  RevisionArtifact,
  RevisionDiffOptions,
  RevisionDiffReport,
  RevisionSideSummary,
  RevisionSourceKind,
  WaiverDiffEntry,
  WaiverDiffSummary,
} from './types.ts';

const DEFAULT_BOARD_ID = 'default';
const SEVERITY_RANK: Record<Severity, number> = { low: 1, medium: 2, high: 3, critical: 4 };
const CONCLUSION_RANK: Record<CheckConclusion, number> = {
  NOT_APPLICABLE: 0,
  PASS: 1,
  UNKNOWN: 2,
  RISK: 3,
  FAIL: 4,
};
const MIL_TO_MM = 0.0254;
const CRITICAL_INTERFACE_NET_RE = /(?:^|[_./-])(?:USB[_-]?(?:D[PM+-]|DP|DM|ID|CC[12])|CC[12]|D[+-]|I2C\d*[_-]?S(?:DA|CL)|S(?:DA|CL)\d*|SPI\d*[_-]?(?:MOSI|MISO|SCLK|SCK|CS|NSS)|UART\d*[_-]?(?:TX|RX|TXD|RXD)|CAN\d*[_-]?(?:H|L|TX|RX)|RS485[_-]?[AB]|485[_-]?[AB]|SWD(?:IO|CLK)|JTAG|TDI|TDO|TMS|TCK|NRST|RESET|RST|BOOT\d*|ETH[_-]?(?:TX|RX|MDIO|MDC)|RGMII|RMII|MIPI|LVDS|HDMI)(?=$|[_./-])/i;
const PROTECTION_PART_RE = /\b(?:tvs|esd|usblc|sr05|prtr|tpd\d|pesd|smaj|smbj|smcj|p[46]ke|mov|varistor|zener|schottky|optocoupler|isolator|adum\d|iso\d|ptc|polyfuse|fuse)\b|防静电|瞬态抑制|保护管|保险丝|自恢复|光耦|隔离/i;
const DIVIDER_NET_OR_PIN_RE = /(?:^|[_./-])(?:FB|VFB|ADJ|VSENSE|V_SENSE|SENSE|ADC\d*|DIV|VDIV|VREF|REF|COMP|OVP|UVLO)(?=$|[_./-])/i;
const REGULATOR_OR_POWER_BRIDGE_RE = /\b(?:ldo|buck|boost|dcdc|dc-dc|regulator|pmic|ams1117|lm1117|mp1584|mp2307|tps54|tps62|sy8089|rt9013|me6211|xc6206|ht7333|xl4015|lm2596)\b|稳压|降压|升压|电源芯片/i;

const r2 = (n: number): number => Number(n.toFixed(2));
const r1 = (n: number): number => Number(n.toFixed(1));

interface MergedComponent {
  key: string;
  designator: string;
  uniqueIds: string[];
  primary: ProjectComponent;
  pins: Map<string, { number: string; name: string; net: string }>;
}

function isUnannotatedDesignator(des: string): boolean {
  const t = des.trim();
  return !t || t.includes('?');
}

// A repeated reference on either revision requires instance identity on both.
// Side-specific keys leave missing or conflicting identities explicitly unmatched.
function instanceKeys<T extends ProjectComponent | PcbComponentPlacement>(before: T[], after: T[]) {
  const repeated = new Set<string>();
  const ref = (c: T) => c.designator.trim().toUpperCase();
  const group = (items: T[]) => {
    const groups = new Map<string, T[]>();
    const seen = new Set<string>();
    for (const c of items) {
      const des = ref(c);
      if (seen.has(des) || isUnannotatedDesignator(des)) repeated.add(des);
      seen.add(des);
      const key = JSON.stringify([des, c.uniqueId?.trim()]);
      const rows = groups.get(key) ?? [];
      rows.push(c);
      groups.set(key, rows);
    }
    return groups;
  };
  const left = group(before), right = group(after);
  const index = (groups: Map<string, T[]>, side: string) => {
    const entries: Array<[string, T]> = [];
    for (const [key, rows] of groups) {
      const first = rows[0], des = ref(first);
      const pins = new Set<string>();
      const units = rows.length > 1 && 'pins' in first && rows.every(c =>
        'pins' in c && c.partNumber === first.partNumber && c.value === first.value &&
        c.footprint === first.footprint && c.pins.length && c.pins.every(p => {
          const n = p.number.trim();
          if (!n || pins.has(n)) return false;
          pins.add(n);
          return true;
        }));
      const reliable = first.uniqueId?.trim() && (rows.length === 1 || units);
      for (const [i, c] of rows.entries()) {
        entries.push([!repeated.has(des) ? des : reliable ? key : JSON.stringify([side, key, i]), c]);
      }
    }
    return entries;
  };
  return [index(left, 'base'), index(right, 'head')] as const;
}

function mergeComponentsByDesignator(components: Array<[string, ProjectComponent]>): Map<string, MergedComponent> {
  const map = new Map<string, MergedComponent>();
  for (const [key, c] of components) {
    const rawDes = c.designator.trim();
    let entry = map.get(key);
    if (!entry) {
      entry = {
        key,
        designator: rawDes || c.uniqueId,
        uniqueIds: [c.uniqueId],
        primary: c,
        pins: new Map(),
      };
      map.set(key, entry);
    } else {
      if (!entry.uniqueIds.includes(c.uniqueId)) entry.uniqueIds.push(c.uniqueId);
      // Fill optional metadata if primary was missing it
      const p = entry.primary;
      entry.primary = {
        ...p,
        value: p.value || c.value,
        ratedVoltage: p.ratedVoltage || c.ratedVoltage,
        footprint: p.footprint || c.footprint,
        libraryFootprint: p.libraryFootprint || c.libraryFootprint,
        lcscId: p.lcscId || c.lcscId,
        manufacturer: p.manufacturer || c.manufacturer,
        supplyVoltage: p.supplyVoltage || c.supplyVoltage,
        partNumber: p.partNumber !== 'UNKNOWN' ? p.partNumber : c.partNumber,
      };
    }
    for (const pin of c.pins) {
      const pinNum = pin.number.trim() || pin.name.trim();
      if (!pinNum) continue;
      const existing = entry.pins.get(pinNum);
      if (!existing || (!existing.net && pin.net)) {
        entry.pins.set(pinNum, { number: pinNum, name: pin.name.trim() || pinNum, net: pin.net.trim() });
      }
    }
  }
  return map;
}

function lookupInstance(parts: Map<string, MergedComponent>, item: { designator: string; uniqueId?: string }) {
  const ref = item.designator.trim().toUpperCase();
  return parts.get(ref) ?? parts.get(JSON.stringify([ref, item.uniqueId?.trim()]));
}

function toComponentSummary(m: MergedComponent): ComponentDiffSummary {
  const c = m.primary;
  return {
    designator: m.designator,
    uniqueId: m.uniqueIds[0],
    partNumber: c.partNumber,
    ...(c.displayName && c.displayName !== c.partNumber ? { displayName: c.displayName } : {}),
    ...(c.value ? { value: c.value } : {}),
    ...(c.ratedVoltage ? { ratedVoltage: c.ratedVoltage } : {}),
    ...(c.footprint ? { footprint: c.footprint } : {}),
    ...(c.libraryFootprint ? { libraryFootprint: c.libraryFootprint } : {}),
    ...(c.lcscId ? { lcscId: c.lcscId } : {}),
    ...(c.addIntoBom !== undefined ? { addIntoBom: c.addIntoBom } : {}),
    pinCount: m.pins.size,
  };
}

function normStr(v: string | undefined): string {
  return (v ?? '').trim();
}

function diffComponentsAndPins(
  baseSnap: ProjectSnapshot,
  headSnap: ProjectSnapshot,
): {
  components: BoardRevisionDiff['components'];
  pinChanges: PinRewiringChange[];
  baseMerged: Map<string, MergedComponent>;
  headMerged: Map<string, MergedComponent>;
} {
  const [baseParts, headParts] = instanceKeys(baseSnap.components, headSnap.components);
  const baseMerged = mergeComponentsByDesignator(baseParts);
  const headMerged = mergeComponentsByDesignator(headParts);
  const added: ComponentDiffSummary[] = [];
  const removed: ComponentDiffSummary[] = [];
  const modified: ComponentModification[] = [];
  const pinChanges: PinRewiringChange[] = [];

  const allKeys = [...new Set([...baseMerged.keys(), ...headMerged.keys()])].sort((a, b) => a.localeCompare(b));
  for (const key of allKeys) {
    const b = baseMerged.get(key);
    const h = headMerged.get(key);
    if (!b && h) {
      added.push(toComponentSummary(h));
      continue;
    }
    if (b && !h) {
      removed.push(toComponentSummary(b));
      continue;
    }
    if (!b || !h) continue;

    const changes: FieldChange[] = [];
    const compareText = (field: string, bv?: string, hv?: string) => {
      const bn = normStr(bv), hn = normStr(hv);
      if (bn !== hn) changes.push({ field, ...(bn ? { before: bn } : {}), ...(hn ? { after: hn } : {}) });
    };
    compareText('partNumber', b.primary.partNumber, h.primary.partNumber);
    compareText('value', b.primary.value, h.primary.value);
    compareText('ratedVoltage', b.primary.ratedVoltage, h.primary.ratedVoltage);
    compareText('footprint', b.primary.footprint, h.primary.footprint);
    compareText('libraryFootprint', b.primary.libraryFootprint, h.primary.libraryFootprint);
    compareText('lcscId', b.primary.lcscId, h.primary.lcscId);
    compareText('supplyVoltage', b.primary.supplyVoltage, h.primary.supplyVoltage);
    compareText('manufacturer', b.primary.manufacturer, h.primary.manufacturer);
    const bBom = b.primary.addIntoBom ?? true;
    const hBom = h.primary.addIntoBom ?? true;
    if (bBom !== hBom) changes.push({ field: 'addIntoBom', before: bBom, after: hBom });

    if (changes.length > 0) {
      modified.push({
        designator: h.designator,
        before: toComponentSummary(b),
        after: toComponentSummary(h),
        changes,
      });
    }

    const pinNums = [...new Set([...b.pins.keys(), ...h.pins.keys()])].sort((x, y) =>
      x.localeCompare(y, undefined, { numeric: true }),
    );
    for (const pinNum of pinNums) {
      const bp = b.pins.get(pinNum);
      const hp = h.pins.get(pinNum);
      if (!bp && hp) {
        pinChanges.push({
          uniqueId: h.primary.uniqueId, designator: h.designator,
          pinNumber: hp.number,
          pinName: hp.name,
          kind: 'pin_added',
          beforeNet: '',
          afterNet: hp.net,
        });
      } else if (bp && !hp) {
        pinChanges.push({
          uniqueId: b.primary.uniqueId, designator: b.designator,
          pinNumber: bp.number,
          pinName: bp.name,
          kind: 'pin_removed',
          beforeNet: bp.net,
          afterNet: '',
        });
      } else if (bp && hp && bp.net !== hp.net) {
        const kind: PinRewiringChange['kind'] = !bp.net
          ? 'connected'
          : !hp.net
            ? 'disconnected'
            : 'reconnected';
        pinChanges.push({
          uniqueId: h.primary.uniqueId, designator: h.designator,
          pinNumber: hp.number,
          pinName: hp.name || bp.name,
          kind,
          beforeNet: bp.net,
          afterNet: hp.net,
        });
      }
    }
  }

  return { components: { added, removed, modified }, pinChanges, baseMerged, headMerged };
}

function buildNetEndpointMap(snap: ProjectSnapshot): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const net of snap.nets) {
    const name = net.name.trim();
    if (!name) continue;
    let set = map.get(name);
    if (!set) {
      set = new Set<string>();
      map.set(name, set);
    }
    for (const p of net.pins) {
      set.add(`${p.designator.trim().toUpperCase()}.${p.pinNumber.trim()}`);
    }
  }
  for (const c of snap.components) {
    const des = c.designator.trim().toUpperCase();
    for (const p of c.pins) {
      const net = p.net.trim();
      if (!net) continue;
      let set = map.get(net);
      if (!set) {
        set = new Set<string>();
        map.set(net, set);
      }
      set.add(`${des}.${p.number.trim()}`);
    }
  }
  return map;
}

function diffNets(baseSnap: ProjectSnapshot, headSnap: ProjectSnapshot): BoardRevisionDiff['nets'] {
  const baseMap = buildNetEndpointMap(baseSnap);
  const headMap = buildNetEndpointMap(headSnap);
  const added: NetDiffSummary[] = [];
  const removed: NetDiffSummary[] = [];
  const modified: NetModification[] = [];

  const allNets = [...new Set([...baseMap.keys(), ...headMap.keys()])].sort((a, b) => a.localeCompare(b));
  for (const name of allNets) {
    const bSet = baseMap.get(name);
    const hSet = headMap.get(name);
    if (!bSet && hSet) {
      const endpoints = [...hSet].sort();
      added.push({ name, pinCount: endpoints.length, endpoints });
      continue;
    }
    if (bSet && !hSet) {
      const endpoints = [...bSet].sort();
      removed.push({ name, pinCount: endpoints.length, endpoints });
      continue;
    }
    if (!bSet || !hSet) continue;
    const addedPins = [...hSet].filter((ep) => !bSet.has(ep)).sort();
    const removedPins = [...bSet].filter((ep) => !hSet.has(ep)).sort();
    if (addedPins.length > 0 || removedPins.length > 0) {
      modified.push({
        name,
        beforePinCount: bSet.size,
        afterPinCount: hSet.size,
        addedPins,
        removedPins,
      });
    }
  }

  return { added, removed, modified };
}

function snapshotHasPcb(snap?: ProjectSnapshot): boolean {
  if (!snap) return false;
  return Boolean(
    (snap.pcbTraceSegments && snap.pcbTraceSegments.length > 0) ||
    (snap.pcbVias && snap.pcbVias.length > 0) ||
    (snap.pcbPads && snap.pcbPads.length > 0) ||
    (snap.pcbComponents && snap.pcbComponents.length > 0) ||
    (snap.pcbCopperAreas && snap.pcbCopperAreas.length > 0) ||
    snap.pcbBoardOutlineMil ||
    snap.pcbRouting?.hasRouting,
  );
}

function outlineToMm(box?: { minX: number; minY: number; maxX: number; maxY: number }): { widthMm: number; heightMm: number } | undefined {
  if (!box) return undefined;
  return {
    widthMm: r2((box.maxX - box.minX) * MIL_TO_MM),
    heightMm: r2((box.maxY - box.minY) * MIL_TO_MM),
  };
}

function normAngleDeg(deg?: number): number {
  const n = Number(deg ?? 0);
  if (!Number.isFinite(n)) return 0;
  return ((n % 360) + 360) % 360;
}

// Ignore closing vertex, winding and start point, preserving contour adjacency.
function canonicalRing(ring: Array<{ xMil: number; yMil: number }>): string {
  const points = ring.map(p => JSON.stringify([p.xMil, p.yMil]));
  if (points.length > 1 && points[0] === points.at(-1)) points.pop();
  if (!points.length) return '';
  const min = points.reduce((a, b) => a < b ? a : b);
  let best: string | undefined;
  for (const order of [points, [...points].reverse()]) {
    for (const [i, p] of order.entries()) {
      if (p !== min) continue;
      const candidate = order.slice(i).concat(order.slice(0, i)).join(',');
      if (!best || candidate < best) best = candidate;
    }
  }
  return best!;
}

function diffPcb(baseSnap: ProjectSnapshot, headSnap: ProjectSnapshot): PcbRevisionDiff | undefined {
  const hasBasePcb = snapshotHasPcb(baseSnap);
  const hasHeadPcb = snapshotHasPcb(headSnap);
  if (!hasBasePcb && !hasHeadPcb) return undefined;

  const beforeLayerCount = baseSnap.pcbStackup?.layerCount ?? baseSnap.pcbRouting?.copperLayerCount;
  const afterLayerCount = headSnap.pcbStackup?.layerCount ?? headSnap.pcbRouting?.copperLayerCount;
  const stackupChanged = beforeLayerCount !== afterLayerCount;

  const beforeOutlineMm = outlineToMm(baseSnap.pcbBoardOutlineMil);
  const afterOutlineMm = outlineToMm(headSnap.pcbBoardOutlineMil);
  const outlineChanged =
    Boolean(beforeOutlineMm) !== Boolean(afterOutlineMm) ||
    (Boolean(beforeOutlineMm && afterOutlineMm) &&
      (Math.abs(beforeOutlineMm!.widthMm - afterOutlineMm!.widthMm) > 0.05 ||
        Math.abs(beforeOutlineMm!.heightMm - afterOutlineMm!.heightMm) > 0.05));

  const metric = (before: number, after: number) => ({ before, after, delta: after - before });
  const beforeTraces = baseSnap.pcbRouting?.totalTraceSegments ?? baseSnap.pcbTraceSegments?.length ?? 0;
  const afterTraces = headSnap.pcbRouting?.totalTraceSegments ?? headSnap.pcbTraceSegments?.length ?? 0;
  const beforeVias = baseSnap.pcbRouting?.totalVias ?? baseSnap.pcbVias?.length ?? 0;
  const afterVias = headSnap.pcbRouting?.totalVias ?? headSnap.pcbVias?.length ?? 0;
  const beforePads = baseSnap.pcbPads?.length ?? 0;
  const afterPads = headSnap.pcbPads?.length ?? 0;
  const beforePours = baseSnap.pcbCopperAreas?.length ?? 0;
  const afterPours = headSnap.pcbCopperAreas?.length ?? 0;
  const beforePcbComps = baseSnap.pcbComponents?.length ?? 0;
  const afterPcbComps = headSnap.pcbComponents?.length ?? 0;

  const placementChanges: PcbPlacementChange[] = [];
  const [basePlacements, headPlacements] = instanceKeys(baseSnap.pcbComponents ?? [], headSnap.pcbComponents ?? []);
  const baseCompMap = new Map(basePlacements);
  const headCompMap = new Map(headPlacements);
  const allPcbDes = [...new Set([...baseCompMap.keys(), ...headCompMap.keys()])].sort();

  for (const des of allPcbDes) {
    const b = baseCompMap.get(des);
    const h = headCompMap.get(des);
    if (!b && h) {
      placementChanges.push({
        uniqueId: h.uniqueId, designator: h.designator,
        kind: 'added',
        after: { xMil: r1(h.xMil), yMil: r1(h.yMil), layer: h.layer, rotationDeg: h.rotationDeg, footprint: h.footprint },
      });
    } else if (b && !h) {
      placementChanges.push({
        uniqueId: b.uniqueId, designator: b.designator,
        kind: 'removed',
        before: { xMil: r1(b.xMil), yMil: r1(b.yMil), layer: b.layer, rotationDeg: b.rotationDeg, footprint: b.footprint },
      });
    } else if (b && h) {
      const beforeObj = { xMil: r1(b.xMil), yMil: r1(b.yMil), layer: b.layer, rotationDeg: b.rotationDeg, footprint: b.footprint };
      const afterObj = { xMil: r1(h.xMil), yMil: r1(h.yMil), layer: h.layer, rotationDeg: h.rotationDeg, footprint: h.footprint };
      const dist = Math.hypot(h.xMil - b.xMil, h.yMil - b.yMil);
      if (b.layer !== h.layer) {
        placementChanges.push({ uniqueId: h.uniqueId, designator: h.designator, kind: 'layer_changed', before: beforeObj, after: afterObj, deltaMil: r1(dist) });
      } else if (normStr(b.footprint) && normStr(h.footprint) && normStr(b.footprint) !== normStr(h.footprint)) {
        placementChanges.push({ uniqueId: h.uniqueId, designator: h.designator, kind: 'footprint_changed', before: beforeObj, after: afterObj, deltaMil: r1(dist) });
      } else if (dist >= 5) {
        placementChanges.push({ uniqueId: h.uniqueId, designator: h.designator, kind: 'moved', before: beforeObj, after: afterObj, deltaMil: r1(dist) });
      } else if (Math.abs(normAngleDeg(b.rotationDeg) - normAngleDeg(h.rotationDeg)) >= 1) {
        placementChanges.push({ uniqueId: h.uniqueId, designator: h.designator, kind: 'rotated', before: beforeObj, after: afterObj });
      }
    }
  }

  const netTraceChanges: PcbNetTraceChange[] = [];
  const baseNetMap = new Map<string, PcbNetTraceSummary>((baseSnap.pcbRouting?.netTraces ?? []).map((t) => [t.net, t]));
  const headNetMap = new Map<string, PcbNetTraceSummary>((headSnap.pcbRouting?.netTraces ?? []).map((t) => [t.net, t]));
  for (const net of [...new Set([...baseNetMap.keys(), ...headNetMap.keys()])].sort()) {
    const b = baseNetMap.get(net);
    const h = headNetMap.get(net);
    if (!b && h) {
      netTraceChanges.push({
        net,
        kind: 'added',
        afterMinWidthMil: h.minWidthMil,
        afterLengthMil: h.totalLengthMil,
        afterSegments: h.segmentCount,
      });
    } else if (b && !h) {
      netTraceChanges.push({
        net,
        kind: 'removed',
        beforeMinWidthMil: b.minWidthMil,
        beforeLengthMil: b.totalLengthMil,
        beforeSegments: b.segmentCount,
      });
    } else if (b && h) {
      const widthChanged = Math.abs(b.minWidthMil - h.minWidthMil) >= 0.5;
      const lenDelta = Math.abs(b.totalLengthMil - h.totalLengthMil);
      const lenChanged = lenDelta >= Math.max(25, b.totalLengthMil * 0.15);
      if (widthChanged || lenChanged) {
        netTraceChanges.push({
          net,
          kind: 'modified',
          beforeMinWidthMil: b.minWidthMil,
          afterMinWidthMil: h.minWidthMil,
          beforeLengthMil: b.totalLengthMil,
          afterLengthMil: h.totalLengthMil,
          beforeSegments: b.segmentCount,
          afterSegments: h.segmentCount,
        });
      }
    }
  }

  const pourKeys = (areas?: PcbCopperAreaSummary[]) => {
    const m = new Map<string, { net: string; layer: number }>();
    const counts = new Map<string, number>();
    for (const a of areas ?? []) {
      const net = a.net.trim();
      const box = a.bboxMil;
      const geometry = a.contoursMil?.length ? a.contoursMil.map(canonicalRing).sort()
        : box && [box.minX, box.minY, box.maxX, box.maxY];
      const signature = JSON.stringify([net, a.layer, a.pourType, !!a.outlineOnly, a.areaMm2, geometry]);
      const index = counts.get(signature) ?? 0;
      counts.set(signature, index + 1);
      m.set(signature + ':' + index, { net, layer: a.layer });
    }
    return m;
  };
  const bPourMap = pourKeys(baseSnap.pcbCopperAreas);
  const hPourMap = pourKeys(headSnap.pcbCopperAreas);
  const addedCopperPours = [...hPourMap.entries()].filter(([k]) => !bPourMap.has(k)).map(([, v]) => v);
  const removedCopperPours = [...bPourMap.entries()].filter(([k]) => !hPourMap.has(k)).map(([, v]) => v);

  const hasRatlines =
    baseSnap.pcbRouting?.unroutedRatlineCount !== undefined ||
    headSnap.pcbRouting?.unroutedRatlineCount !== undefined;

  return {
    hasBasePcb,
    hasHeadPcb,
    stackupChanged,
    beforeLayerCount,
    afterLayerCount,
    outlineChanged,
    beforeOutlineMm,
    afterOutlineMm,
    metrics: {
      traceSegments: metric(beforeTraces, afterTraces),
      vias: metric(beforeVias, afterVias),
      pads: metric(beforePads, afterPads),
      copperAreas: metric(beforePours, afterPours),
      pcbComponents: metric(beforePcbComps, afterPcbComps),
      ...(hasRatlines
        ? {
            unroutedRatlines: metric(
              baseSnap.pcbRouting?.unroutedRatlineCount ?? 0,
              headSnap.pcbRouting?.unroutedRatlineCount ?? 0,
            ),
          }
        : {}),
      upchargeVias: metric(baseSnap.pcbRouting?.upchargeVias.length ?? 0, headSnap.pcbRouting?.upchargeVias.length ?? 0),
      extremeVias: metric(baseSnap.pcbRouting?.extremeVias.length ?? 0, headSnap.pcbRouting?.extremeVias.length ?? 0),
      annularRingVias: metric(baseSnap.pcbRouting?.annularRingVias?.length ?? 0, headSnap.pcbRouting?.annularRingVias?.length ?? 0),
    },
    placementChanges,
    netTraceChanges,
    addedCopperPours,
    removedCopperPours,
  };
}

function parseVoltageRatingNum(raw?: string): number | null {
  if (!raw) return null;
  const m = /(\d+(?:\.\d+)?)\s*[vV]/.exec(raw.trim());
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isFinite(v) && v > 0 ? v : null;
}

function isDecouplingCap(m: MergedComponent): { isDecoupling: boolean; railNet?: string; gndNet?: string } {
  if (!isCapacitor(m.primary) || !isPopulated(m.primary) || m.pins.size !== 2) {
    return { isDecoupling: false };
  }
  const nets = [...m.pins.values()].map((p) => p.net.trim()).filter(Boolean);
  if (nets.length !== 2) return { isDecoupling: false };
  const rail = nets.find((n) => isPositivePowerRailNet(n));
  const gnd = nets.find((n) => isGroundNet(n));
  if (rail && gnd) return { isDecoupling: true, railNet: rail, gndNet: gnd };
  return { isDecoupling: false };
}

function isProtectionDevice(c: ProjectComponent): boolean {
  const text = `${c.partNumber} ${c.displayName} ${c.description ?? ''}`;
  return (
    isFuse(c) ||
    isBidirectionalTvsOrSuppressor(c) ||
    isTwoPinDiode(c) ||
    PROTECTION_PART_RE.test(text)
  );
}

function isDividerOrFeedbackResistor(m: MergedComponent, allComponents: Map<string, MergedComponent>): { isDivider: boolean; reason?: string; nets: string[] } {
  if (!isResistor(m.primary) || m.pins.size !== 2) return { isDivider: false, nets: [] };
  const nets = [...m.pins.values()].map((p) => p.net.trim()).filter(Boolean);
  if (nets.length < 2) return { isDivider: false, nets };
  const explicitDividerNet = nets.find((n) => DIVIDER_NET_OR_PIN_RE.test(n));
  if (explicitDividerNet) {
    return { isDivider: true, reason: `连接反馈/分压网络 ${explicitDividerNet}`, nets };
  }
  // Check if one end is a power rail or GND and the other end connects to another resistor & an IC feedback/sense/ADC pin
  const hasPowerOrGnd = nets.some((n) => isPositivePowerRailNet(n) || isGroundNet(n));
  const midNet = nets.find((n) => !isPositivePowerRailNet(n) && !isGroundNet(n));
  if (!hasPowerOrGnd || !midNet) return { isDivider: false, nets };

  let siblingResistor = false;
  let fbPinRef: string | undefined;
  for (const other of allComponents.values()) {
    if (other.key === m.key) continue;
    for (const p of other.pins.values()) {
      if (p.net.trim() !== midNet) continue;
      if (isResistor(other.primary) && isPopulated(other.primary)) siblingResistor = true;
      if (isIcOrActive(other.primary) && DIVIDER_NET_OR_PIN_RE.test(p.name)) {
        fbPinRef = `${other.designator}.${p.name}`;
      }
    }
  }
  if (siblingResistor && fbPinRef) {
    return { isDivider: true, reason: `参与 ${fbPinRef} (${midNet}) 分压网络`, nets };
  }
  return { isDivider: false, nets };
}

function detectHighRiskChanges(
  boardId: string | undefined,
  components: BoardRevisionDiff['components'],
  pinChanges: PinRewiringChange[],
  nets: BoardRevisionDiff['nets'],
  baseMerged: Map<string, MergedComponent>,
  headMerged: Map<string, MergedComponent>,
): HighRiskChange[] {
  const risks: HighRiskChange[] = [];
  const seen = new Set<string>();
  const pushRisk = (r: Omit<HighRiskChange, 'id'>) => {
    const id = `${r.category}:${boardId ?? 'default'}:${r.designators.join(',')}:${r.nets.join(',')}:${r.title}`;
    if (seen.has(id)) return;
    seen.add(id);
    risks.push({ id, ...r, ...(boardId && boardId !== DEFAULT_BOARD_ID ? { boardId } : {}) });
  };

  // 1. Power rail broken or removed
  for (const removedNet of nets.removed) {
    if (isPositivePowerRailNet(removedNet.name) || isGroundNet(removedNet.name)) {
      pushRisk({
        category: 'power_rail_broken_or_removed',
        severity: 'critical',
        title: `电源/地网络被移除：${removedNet.name}`,
        detail: `原版本电源/地网络 ${removedNet.name}（曾连接 ${removedNet.pinCount} 个引脚：${removedNet.endpoints.slice(0, 6).join(', ')}）在新版本中消失。`,
        designators: [...new Set(removedNet.endpoints.map((e) => e.split('.')[0]!))],
        nets: [removedNet.name],
      });
    }
  }

  for (const pc of pinChanges) {
    const bComp = lookupInstance(baseMerged, pc);
    const isPowerPin = CORE_POWER_PIN_RE.test(pc.pinName) || POSITIVE_POWER_PIN_RE.test(pc.pinName);
    const beforeIsPowerRail = isPositivePowerRailNet(pc.beforeNet) || isGroundNet(pc.beforeNet);
    if (bComp && isIcOrActive(bComp.primary) && (isPowerPin || beforeIsPowerRail)) {
      const beforeV = parseVoltageFromNetName(pc.beforeNet);
      const afterV = parseVoltageFromNetName(pc.afterNet);
      if (pc.kind === 'disconnected' || pc.kind === 'pin_removed') {
        pushRisk({
          category: 'power_rail_broken_or_removed',
          severity: 'critical',
          title: `芯片电源/地引脚断开：${pc.designator}.${pc.pinName}(#${pc.pinNumber})`,
          detail: `${pc.designator} 的引脚 ${pc.pinName}(#${pc.pinNumber}) 从 ${pc.beforeNet || 'OPEN'} 断开为 OPEN，存在电源轨断裂或浮空风险。`,
          designators: [pc.designator],
          nets: pc.beforeNet ? [pc.beforeNet] : [],
        });
      } else if (beforeIsPowerRail && (pc.afterNet === '' || (beforeV !== null && afterV !== null && Math.abs(beforeV - afterV) > 0.1) || (isPositivePowerRailNet(pc.beforeNet) && isGroundNet(pc.afterNet)) || (isGroundNet(pc.beforeNet) && isPositivePowerRailNet(pc.afterNet)))) {
        pushRisk({
          category: 'power_rail_broken_or_removed',
          severity: 'critical',
          title: `芯片电源域改接：${pc.designator}.${pc.pinName}(#${pc.pinNumber})`,
          detail: `${pc.designator}.${pc.pinName}(#${pc.pinNumber}) 由 ${pc.beforeNet} 改接至 ${pc.afterNet || 'OPEN'}，可能引起供电域不匹配或短路。`,
          designators: [pc.designator],
          nets: [pc.beforeNet, pc.afterNet].filter(Boolean),
        });
      }
    }
  }

  // Power bridge / regulator / fuse / power inductor removed or set to DNP
  for (const rem of components.removed) {
    const bm = lookupInstance(baseMerged, rem);
    if (!bm) continue;
    const partText = `${bm.primary.partNumber} ${bm.primary.displayName} ${bm.primary.description ?? ''}`;
    const touchesPower = [...bm.pins.values()].some((p) => isPositivePowerRailNet(p.net));
    if (touchesPower && (REGULATOR_OR_POWER_BRIDGE_RE.test(partText) || isInductorOrBead(bm.primary))) {
      const railNets = [...new Set([...bm.pins.values()].map((p) => p.net).filter((n) => isPositivePowerRailNet(n)))];
      pushRisk({
        category: 'power_rail_broken_or_removed',
        severity: 'high',
        title: `电源通路器件被移除：${rem.designator} (${rem.partNumber})`,
        detail: `连接电源轨 ${railNets.join(', ')} 的电源/滤波器件 ${rem.designator} (${rem.partNumber}) 被移除，请核对下游供电连续性。`,
        designators: [rem.designator],
        nets: railNets,
      });
    }
  }

  // 2. Decoupling capacitor removed, DNP, disconnected, or significantly reduced
  for (const rem of components.removed) {
    const bm = lookupInstance(baseMerged, rem);
    if (!bm) continue;
    const dec = isDecouplingCap(bm);
    if (dec.isDecoupling) {
      pushRisk({
        category: 'decoupling_cap_removed_or_reduced',
        severity: 'high',
        title: `去耦电容被删除：${rem.designator} (${rem.value || rem.partNumber})`,
        detail: `原跨接于 ${dec.railNet} ↔ ${dec.gndNet} 的去耦电容 ${rem.designator} (${rem.value || rem.partNumber}) 已被删除。`,
        designators: [rem.designator],
        nets: [dec.railNet!, dec.gndNet!],
      });
    }
  }

  for (const mod of components.modified) {
    const bm = lookupInstance(baseMerged, mod.before);
    const hm = lookupInstance(headMerged, mod.after);
    if (!bm || !hm) continue;

    const bDec = isDecouplingCap(bm);
    if (bDec.isDecoupling) {
      if (!isPopulated(hm.primary)) {
        pushRisk({
          category: 'decoupling_cap_removed_or_reduced',
          severity: 'high',
          title: `去耦电容被设为不贴/DNP：${mod.designator}`,
          detail: `跨接于 ${bDec.railNet} ↔ ${bDec.gndNet} 的去耦电容 ${mod.designator} 由贴装改为 DNP/不进 BOM。`,
          designators: [mod.designator],
          nets: [bDec.railNet!, bDec.gndNet!],
        });
      } else {
        const bUf = parseCapacitanceUf(bm.primary);
        const hUf = parseCapacitanceUf(hm.primary);
        if (bUf !== null && hUf !== null && hUf < bUf * 0.5) {
          pushRisk({
            category: 'decoupling_cap_removed_or_reduced',
            severity: 'high',
            title: `去耦电容容值大幅缩减：${mod.designator} (${mod.before.value} → ${mod.after.value})`,
            detail: `电源轨 ${bDec.railNet} 去耦电容 ${mod.designator} 容值由 ${bUf}uF 降至 ${hUf}uF（降幅超过 50%），请复核瞬态跌落与纹波裕量。`,
            designators: [mod.designator],
            nets: [bDec.railNet!, bDec.gndNet!],
          });
        }
      }
    }

    // 3a. Capacitor voltage rating decreased or removed
    if (isCapacitor(bm.primary) && isCapacitor(hm.primary) && isPopulated(hm.primary)) {
      const bV = parseVoltageRatingNum(bm.primary.ratedVoltage);
      const hV = parseVoltageRatingNum(hm.primary.ratedVoltage);
      const capNets = [...new Set([...hm.pins.values()].map((p) => p.net).filter(Boolean))];
      if (bV !== null && hV !== null && hV < bV) {
        pushRisk({
          category: 'voltage_rating_or_divider_changed',
          severity: 'high',
          title: `电容耐压降级：${mod.designator} (${bm.primary.ratedVoltage} → ${hm.primary.ratedVoltage})`,
          detail: `电容 ${mod.designator} 额定耐压由 ${bV}V 下调至 ${hV}V，请重新核算直流偏置与耐压降额裕量。`,
          designators: [mod.designator],
          nets: capNets,
        });
      } else if (bV !== null && hV === null && mod.changes.some((c) => c.field === 'ratedVoltage' || c.field === 'partNumber')) {
        pushRisk({
          category: 'voltage_rating_or_divider_changed',
          severity: 'high',
          title: `电容耐压规格丢失：${mod.designator} (${bm.primary.ratedVoltage} → 未知)`,
          detail: `电容 ${mod.designator} 改版后缺失显式耐压标注（原 ${bm.primary.ratedVoltage}），无法确认耐压降额是否达标。`,
          designators: [mod.designator],
          nets: capNets,
        });
      }
    }

    // 3b. Voltage divider / feedback resistor value changed
    const divInfo = isDividerOrFeedbackResistor(bm, baseMerged);
    if (divInfo.isDivider) {
      const bOhm = parseResistanceOhms(bm.primary);
      const hOhm = parseResistanceOhms(hm.primary);
      const valueChanged = mod.changes.some((c) => c.field === 'value' || c.field === 'addIntoBom');
      if (valueChanged && (bOhm !== hOhm || !isPopulated(hm.primary))) {
        pushRisk({
          category: 'voltage_rating_or_divider_changed',
          severity: 'critical',
          title: `分压/反馈电阻参数变更：${mod.designator} (${mod.before.value || '?'} → ${mod.after.value || '?'})`,
          detail: `${mod.designator}（${divInfo.reason}）阻值或贴装状态由 ${mod.before.value || '未知'} 变更为 ${mod.after.value || '未知'}，将直接改变输出电压或采样比例。`,
          designators: [mod.designator],
          nets: divInfo.nets,
        });
      }
    }
  }

  // Decoupling cap disconnected via pin rewiring
  for (const pc of pinChanges) {
    const bm = lookupInstance(baseMerged, pc);
    if (!bm) continue;
    const bDec = isDecouplingCap(bm);
    if (bDec.isDecoupling && (pc.kind === 'disconnected' || (pc.beforeNet === bDec.railNet && !isPositivePowerRailNet(pc.afterNet)) || (pc.beforeNet === bDec.gndNet && !isGroundNet(pc.afterNet)))) {
      pushRisk({
        category: 'decoupling_cap_removed_or_reduced',
        severity: 'high',
        title: `去耦电容脱离电源/地回路：${pc.designator}.${pc.pinNumber}`,
        detail: `原跨接于 ${bDec.railNet} ↔ ${bDec.gndNet} 的去耦电容 ${pc.designator} 引脚 #${pc.pinNumber} 从 ${pc.beforeNet} 改接至 ${pc.afterNet || 'OPEN'}。`,
        designators: [pc.designator],
        nets: [pc.beforeNet, pc.afterNet].filter(Boolean),
      });
    }
  }

  // Divider resistor removed
  for (const rem of components.removed) {
    const bm = lookupInstance(baseMerged, rem);
    if (!bm) continue;
    const divInfo = isDividerOrFeedbackResistor(bm, baseMerged);
    if (divInfo.isDivider) {
      pushRisk({
        category: 'voltage_rating_or_divider_changed',
        severity: 'critical',
        title: `分压/反馈电阻被移除：${rem.designator} (${rem.value || rem.partNumber})`,
        detail: `${rem.designator}（${divInfo.reason}）已被删除，请复核分压与反馈环路。`,
        designators: [rem.designator],
        nets: divInfo.nets,
      });
    }
  }

  // 4. Critical interface or protection device changed
  for (const rem of components.removed) {
    const bm = lookupInstance(baseMerged, rem);
    if (!bm) continue;
    const devNets = [...new Set([...bm.pins.values()].map((p) => p.net).filter(Boolean))];
    if (isProtectionDevice(bm.primary)) {
      pushRisk({
        category: 'critical_interface_or_protection_changed',
        severity: 'critical',
        title: `保护器件被移除：${rem.designator} (${rem.partNumber})`,
        detail: `ESD/TVS/熔断/钳位保护器件 ${rem.designator} (${rem.partNumber}) 被移除，原保护网络：${devNets.join(', ') || '未命名'}。`,
        designators: [rem.designator],
        nets: devNets,
      });
    } else if (isResistor(bm.primary) && devNets.some((n) => CRITICAL_INTERFACE_NET_RE.test(n) || I2C_NET_RE.test(n))) {
      pushRisk({
        category: 'critical_interface_or_protection_changed',
        severity: 'high',
        title: `关键接口上下拉/端接电阻被移除：${rem.designator} (${rem.value || rem.partNumber})`,
        detail: `挂接于关键接口网络（${devNets.join(', ')}）的电阻 ${rem.designator} 被移除，请核对总线偏置或阻抗端接。`,
        designators: [rem.designator],
        nets: devNets,
      });
    }
  }

  for (const mod of components.modified) {
    const bm = lookupInstance(baseMerged, mod.before);
    const hm = lookupInstance(headMerged, mod.after);
    if (!bm || !hm) continue;
    const devNets = [...new Set([...hm.pins.values()].map((p) => p.net).filter(Boolean))];
    if (isProtectionDevice(bm.primary) && (!isPopulated(hm.primary) || mod.changes.some((c) => c.field === 'partNumber'))) {
      pushRisk({
        category: 'critical_interface_or_protection_changed',
        severity: 'high',
        title: `保护器件型号或贴装变更：${mod.designator}`,
        detail: `保护器件 ${mod.designator}（网络 ${devNets.join(', ') || '未命名'}）发生关键变更：${mod.changes.map((c) => `${c.field}: ${String(c.before ?? '-')} → ${String(c.after ?? '-')}`).join('；')}。`,
        designators: [mod.designator],
        nets: devNets,
      });
    }
  }

  for (const removedNet of nets.removed) {
    if (CRITICAL_INTERFACE_NET_RE.test(removedNet.name) || I2C_NET_RE.test(removedNet.name)) {
      pushRisk({
        category: 'critical_interface_or_protection_changed',
        severity: 'high',
        title: `关键接口网络被移除：${removedNet.name}`,
        detail: `接口/控制网络 ${removedNet.name}（原连接 ${removedNet.pinCount} 脚：${removedNet.endpoints.slice(0, 6).join(', ')}）在新版本中不存在。`,
        designators: [...new Set(removedNet.endpoints.map((e) => e.split('.')[0]!))],
        nets: [removedNet.name],
      });
    }
  }

  for (const pc of pinChanges) {
    const touchesCritical =
      CRITICAL_INTERFACE_NET_RE.test(pc.beforeNet) ||
      CRITICAL_INTERFACE_NET_RE.test(pc.afterNet) ||
      I2C_NET_RE.test(pc.beforeNet) ||
      I2C_NET_RE.test(pc.afterNet);
    if (touchesCritical) {
      pushRisk({
        category: 'critical_interface_or_protection_changed',
        severity: 'high',
        title: `关键接口引脚改接：${pc.designator}.${pc.pinName}(#${pc.pinNumber})`,
        detail: `接口引脚 ${pc.designator}.${pc.pinName}(#${pc.pinNumber}) 由 ${pc.beforeNet || 'OPEN'} 改接至 ${pc.afterNet || 'OPEN'}。`,
        designators: [pc.designator],
        nets: [pc.beforeNet, pc.afterNet].filter(Boolean),
      });
    }
  }

  return risks;
}

function fallbackFindingIdentity(f: AuditFinding): string {
  const board = f.boardId ?? '';
  const ids = [...(f.componentIds ?? [])].map((s) => s.trim()).filter(Boolean).sort().join(',');
  const des = [...f.designators].map((s) => s.trim().toUpperCase()).sort().join(',');
  const nets = [...f.nets].map((s) => s.trim().toUpperCase()).sort().join(',');
  return `${board}|${f.ruleId}|${ids || des}|${nets}`;
}

function findingIdentity(f: AuditFinding): string {
  return f.findingKey ? `fk:${f.findingKey}` : `fb:${fallbackFindingIdentity(f)}`;
}

function isFindingRegressed(base: AuditFinding, head: AuditFinding): string | undefined {
  if (SEVERITY_RANK[head.severity] > SEVERITY_RANK[base.severity]) {
    return `severity_escalated:${base.severity}->${head.severity}`;
  }
  const bConcl = base.conclusion ? CONCLUSION_RANK[base.conclusion] : -1;
  const hConcl = head.conclusion ? CONCLUSION_RANK[head.conclusion] : -1;
  if (bConcl >= 0 && hConcl > bConcl) {
    return `conclusion_worsened:${base.conclusion}->${head.conclusion}`;
  }
  if (base.aggregate && head.aggregate && head.aggregate.total > base.aggregate.total) {
    return `aggregate_increased:${base.aggregate.total}->${head.aggregate.total}`;
  }
  if (head.waiverStatus === 'stale' && base.waiverStatus !== 'stale') {
    return 'waiver_invalidated_stale';
  }
  return undefined;
}

function classifyFindingsDiff(
  baseFindings: AuditFinding[],
  headFindings: AuditFinding[],
  baseCoverage: AuditCoverage | undefined,
  headCoverage: AuditCoverage | undefined,
  boardId: string | undefined,
  alignmentStatus: 'matched' | 'only_in_base' | 'only_in_head',
): FindingDiffClassification {
  const result: FindingDiffClassification = {
    new: [],
    fixed: [],
    regressed: [],
    unchanged: [],
    unverified: [],
  };

  if (alignmentStatus === 'only_in_base') {
    for (const f of baseFindings) {
      result.unverified.push({
        category: 'unverified',
        boardId: f.boardId ?? (boardId !== DEFAULT_BOARD_ID ? boardId : undefined),
        ruleId: f.ruleId,
        findingKey: f.findingKey,
        title: f.title,
        severity: f.severity,
        conclusion: f.conclusion,
        designators: f.designators,
        nets: f.nets,
        baseEvidenceHash: f.evidenceHash,
        reason: 'board_unmatched',
        baseFinding: f,
      });
    }
    return result;
  }

  if (alignmentStatus === 'only_in_head') {
    for (const f of headFindings) {
      result.new.push({
        category: 'new',
        boardId: f.boardId ?? (boardId !== DEFAULT_BOARD_ID ? boardId : undefined),
        ruleId: f.ruleId,
        findingKey: f.findingKey,
        title: f.title,
        severity: f.severity,
        conclusion: f.conclusion,
        designators: f.designators,
        nets: f.nets,
        headEvidenceHash: f.evidenceHash,
        baseFinding: undefined,
        headFinding: f,
      });
    }
    return result;
  }

  const basePassedKeys = new Set(baseCoverage?.passedFindingKeys ?? []);
  const hasHeadPassedKeysField = Array.isArray(headCoverage?.passedFindingKeys);
  const headPassedKeys = new Set(headCoverage?.passedFindingKeys ?? []);
  const headWaivedByKey = new Map<string, WaivedFindingRecord>();
  const headWaivedByExact = new Set<string>();
  for (const w of headCoverage?.waivedFindings ?? []) {
    if (w.findingKey) headWaivedByKey.set(w.findingKey, w);
    if (w.findingKey && w.evidenceHash) headWaivedByExact.add(`${w.findingKey}|${w.evidenceHash}`);
  }

  const headBuckets = new Map<string, AuditFinding[]>();
  const unmatchedHead = new Set<AuditFinding>(headFindings);
  for (const f of headFindings) {
    const id = findingIdentity(f);
    const list = headBuckets.get(id);
    if (list) list.push(f);
    else headBuckets.set(id, [f]);
  }

  for (const bf of baseFindings) {
    const id = findingIdentity(bf);
    const bucket = headBuckets.get(id);
    // Prefer exact evidenceHash match first if multiple share an identity
    let matchIdx = -1;
    if (bucket?.length) {
      matchIdx = bf.evidenceHash
        ? bucket.findIndex((hf) => hf.evidenceHash === bf.evidenceHash)
        : 0;
      if (matchIdx < 0) matchIdx = 0;
    }
    if (bucket && matchIdx >= 0) {
      const hf = bucket.splice(matchIdx, 1)[0]!;
      unmatchedHead.delete(hf);
      const regReason = isFindingRegressed(bf, hf);
      const evidenceChanged = Boolean(bf.evidenceHash && hf.evidenceHash && bf.evidenceHash !== hf.evidenceHash);
      if (regReason) {
        result.regressed.push({
          category: 'regressed',
          boardId: hf.boardId ?? bf.boardId,
          ruleId: hf.ruleId,
          findingKey: hf.findingKey ?? bf.findingKey,
          title: hf.title,
          severity: hf.severity,
          beforeSeverity: bf.severity,
          conclusion: hf.conclusion,
          beforeConclusion: bf.conclusion,
          designators: hf.designators,
          nets: hf.nets,
          baseEvidenceHash: bf.evidenceHash,
          headEvidenceHash: hf.evidenceHash,
          evidenceChanged,
          reason: regReason,
          baseFinding: bf,
          headFinding: hf,
        });
      } else {
        result.unchanged.push({
          category: 'unchanged',
          boardId: hf.boardId ?? bf.boardId,
          ruleId: hf.ruleId,
          findingKey: hf.findingKey ?? bf.findingKey,
          title: hf.title,
          severity: hf.severity,
          conclusion: hf.conclusion,
          designators: hf.designators,
          nets: hf.nets,
          baseEvidenceHash: bf.evidenceHash,
          headEvidenceHash: hf.evidenceHash,
          evidenceChanged,
          baseFinding: bf,
          headFinding: hf,
        });
      }
      continue;
    }

    // Disappeared from head active findings: strictly verify before claiming `fixed`.
    const waivedInHead = Boolean(
      (bf.findingKey && bf.evidenceHash && headWaivedByExact.has(`${bf.findingKey}|${bf.evidenceHash}`)) ||
      (bf.findingKey && headWaivedByKey.has(bf.findingKey)),
    );
    if (waivedInHead) {
      result.unverified.push({
        category: 'unverified',
        boardId: bf.boardId,
        ruleId: bf.ruleId,
        findingKey: bf.findingKey,
        title: bf.title,
        severity: bf.severity,
        conclusion: bf.conclusion,
        designators: bf.designators,
        nets: bf.nets,
        baseEvidenceHash: bf.evidenceHash,
        reason: 'waived_in_head',
        baseFinding: bf,
      });
    } else if (!bf.findingKey) {
      result.unverified.push({
        category: 'unverified',
        boardId: bf.boardId,
        ruleId: bf.ruleId,
        title: bf.title,
        severity: bf.severity,
        conclusion: bf.conclusion,
        designators: bf.designators,
        nets: bf.nets,
        baseEvidenceHash: bf.evidenceHash,
        reason: 'missing_finding_key',
        baseFinding: bf,
      });
    } else if (!hasHeadPassedKeysField) {
      result.unverified.push({
        category: 'unverified',
        boardId: bf.boardId,
        ruleId: bf.ruleId,
        findingKey: bf.findingKey,
        title: bf.title,
        severity: bf.severity,
        conclusion: bf.conclusion,
        designators: bf.designators,
        nets: bf.nets,
        baseEvidenceHash: bf.evidenceHash,
        reason: 'missing_passed_finding_keys',
        baseFinding: bf,
      });
    } else if (headPassedKeys.has(bf.findingKey)) {
      result.fixed.push({
        category: 'fixed',
        boardId: bf.boardId,
        ruleId: bf.ruleId,
        findingKey: bf.findingKey,
        title: bf.title,
        severity: bf.severity,
        conclusion: bf.conclusion,
        designators: bf.designators,
        nets: bf.nets,
        baseEvidenceHash: bf.evidenceHash,
        reason: 'verified_in_passed_finding_keys',
        baseFinding: bf,
      });
    } else {
      result.unverified.push({
        category: 'unverified',
        boardId: bf.boardId,
        ruleId: bf.ruleId,
        findingKey: bf.findingKey,
        title: bf.title,
        severity: bf.severity,
        conclusion: bf.conclusion,
        designators: bf.designators,
        nets: bf.nets,
        baseEvidenceHash: bf.evidenceHash,
        reason: 'not_in_passed_finding_keys',
        baseFinding: bf,
      });
    }
  }

  for (const hf of unmatchedHead) {
    // If base explicitly verified this exact findingKey as PASS and head now fails it -> regressed!
    if (hf.findingKey && basePassedKeys.has(hf.findingKey)) {
      result.regressed.push({
        category: 'regressed',
        boardId: hf.boardId,
        ruleId: hf.ruleId,
        findingKey: hf.findingKey,
        title: hf.title,
        severity: hf.severity,
        conclusion: hf.conclusion,
        designators: hf.designators,
        nets: hf.nets,
        headEvidenceHash: hf.evidenceHash,
        reason: 'regressed_from_passed_in_base',
        headFinding: hf,
      });
    } else {
      result.new.push({
        category: 'new',
        boardId: hf.boardId,
        ruleId: hf.ruleId,
        findingKey: hf.findingKey,
        title: hf.title,
        severity: hf.severity,
        conclusion: hf.conclusion,
        designators: hf.designators,
        nets: hf.nets,
        headEvidenceHash: hf.evidenceHash,
        headFinding: hf,
      });
    }
  }

  return result;
}

function evaluateWaiverLinkage(
  waivers: PolicyWaiver[],
  headFindings: AuditFinding[],
  headWaived: WaivedFindingRecord[],
  headPassedKeys: ReadonlySet<string>,
  boardId: string | undefined,
): WaiverDiffSummary {
  const reusable: WaiverDiffEntry[] = [];
  const invalidated: WaiverDiffEntry[] = [];
  const resolvedOrNotTriggered: WaiverDiffEntry[] = [];

  const dedupedWaivers: PolicyWaiver[] = [];
  const seenWaiver = new Set<string>();
  const addWaiver = (w: PolicyWaiver) => {
    const k = `${w.ruleId.toUpperCase()}|${w.findingKey ?? ''}|${w.evidenceHash ?? ''}|${w.target.trim().toUpperCase()}`;
    if (seenWaiver.has(k)) return;
    seenWaiver.add(k);
    dedupedWaivers.push(w);
  };
  for (const w of waivers) addWaiver(w);
  for (const wr of headWaived) addWaiver(wr.waiver);

  const headActiveByKey = new Map<string, AuditFinding>();
  for (const f of headFindings) {
    if (f.findingKey) headActiveByKey.set(f.findingKey, f);
  }
  const headWaivedByKey = new Map<string, WaivedFindingRecord>();
  for (const wr of headWaived) {
    if (wr.findingKey) headWaivedByKey.set(wr.findingKey, wr);
  }

  const accountedStaleKeys = new Set<string>();

  for (const w of dedupedWaivers) {
    if (w.findingKey && w.evidenceHash) {
      const activeHit = headActiveByKey.get(w.findingKey);
      const waivedHit = headWaivedByKey.get(w.findingKey);

      if (waivedHit) {
        if (waivedHit.evidenceHash === w.evidenceHash) {
          reusable.push({
            status: 'reusable',
            boardId: waivedHit.boardId ?? (boardId !== DEFAULT_BOARD_ID ? boardId : undefined),
            ruleId: w.ruleId,
            target: w.target,
            reason: w.reason,
            approvedBy: w.approvedBy,
            findingKey: w.findingKey,
            waiverEvidenceHash: w.evidenceHash,
            headEvidenceHash: waivedHit.evidenceHash,
            designators: waivedHit.designators,
            nets: waivedHit.nets,
            waivedRecord: waivedHit,
          });
        } else {
          invalidated.push({
            status: 'invalidated',
            boardId: waivedHit.boardId ?? (boardId !== DEFAULT_BOARD_ID ? boardId : undefined),
            ruleId: w.ruleId,
            target: w.target,
            reason: w.reason,
            approvedBy: w.approvedBy,
            findingKey: w.findingKey,
            waiverEvidenceHash: w.evidenceHash,
            headEvidenceHash: waivedHit.evidenceHash,
            invalidationReason: 'evidence_hash_changed',
            designators: waivedHit.designators,
            nets: waivedHit.nets,
          });
        }
        continue;
      }

      if (activeHit) {
        accountedStaleKeys.add(w.findingKey);
        if (activeHit.evidenceHash === w.evidenceHash && activeHit.waiverStatus !== 'stale') {
          reusable.push({
            status: 'reusable',
            boardId: activeHit.boardId ?? (boardId !== DEFAULT_BOARD_ID ? boardId : undefined),
            ruleId: w.ruleId,
            target: w.target,
            reason: w.reason,
            approvedBy: w.approvedBy,
            findingKey: w.findingKey,
            waiverEvidenceHash: w.evidenceHash,
            headEvidenceHash: activeHit.evidenceHash,
            designators: activeHit.designators,
            nets: activeHit.nets,
          });
        } else {
          invalidated.push({
            status: 'invalidated',
            boardId: activeHit.boardId ?? (boardId !== DEFAULT_BOARD_ID ? boardId : undefined),
            ruleId: w.ruleId,
            target: w.target,
            reason: w.reason,
            approvedBy: w.approvedBy,
            findingKey: w.findingKey,
            waiverEvidenceHash: w.evidenceHash,
            headEvidenceHash: activeHit.evidenceHash,
            invalidationReason: activeHit.evidenceHash !== w.evidenceHash ? 'evidence_hash_changed' : 'stale_waiver',
            designators: activeHit.designators,
            nets: activeHit.nets,
          });
        }
        continue;
      }

      resolvedOrNotTriggered.push({
        status: 'resolved_or_not_triggered',
        boardId: boardId !== DEFAULT_BOARD_ID ? boardId : undefined,
        ruleId: w.ruleId,
        target: w.target,
        reason: w.reason,
        approvedBy: w.approvedBy,
        findingKey: w.findingKey,
        waiverEvidenceHash: w.evidenceHash,
        verifiedPass: headPassedKeys.has(w.findingKey),
        designators: [],
        nets: [],
      });
      continue;
    }

    // Legacy waiver without findingKey/evidenceHash
    const targetUpper = w.target.trim().toUpperCase();
    const matchedWaived = headWaived.find(
      (wr) =>
        wr.ruleId.toUpperCase() === w.ruleId.toUpperCase() &&
        wr.waiver.target.trim().toUpperCase() === targetUpper,
    );
    if (matchedWaived) {
      reusable.push({
        status: 'reusable',
        boardId: matchedWaived.boardId,
        ruleId: w.ruleId,
        target: w.target,
        reason: w.reason,
        approvedBy: w.approvedBy,
        findingKey: matchedWaived.findingKey,
        headEvidenceHash: matchedWaived.evidenceHash,
        designators: matchedWaived.designators,
        nets: matchedWaived.nets,
        waivedRecord: matchedWaived,
      });
      continue;
    }

    const matchedActive = headFindings.filter((f) => {
      if (f.ruleId.toUpperCase() !== w.ruleId.toUpperCase()) return false;
      const des = f.designators.map((d) => d.replace(/\[.*\]$/, '').trim().toUpperCase());
      const nets = f.nets.map((n) => n.trim().toUpperCase());
      return des.includes(targetUpper) || nets.some((n) => n === targetUpper || n.startsWith(targetUpper + '.'));
    });
    if (matchedActive.length > 0) {
      for (const f of matchedActive) {
        if (f.findingKey) accountedStaleKeys.add(f.findingKey);
        invalidated.push({
          status: 'invalidated',
          boardId: f.boardId,
          ruleId: w.ruleId,
          target: w.target,
          reason: w.reason,
          approvedBy: w.approvedBy,
          findingKey: f.findingKey,
          headEvidenceHash: f.evidenceHash,
          invalidationReason: 'legacy_unhashed_waiver',
          designators: f.designators,
          nets: f.nets,
        });
      }
    } else {
      resolvedOrNotTriggered.push({
        status: 'resolved_or_not_triggered',
        boardId: boardId !== DEFAULT_BOARD_ID ? boardId : undefined,
        ruleId: w.ruleId,
        target: w.target,
        reason: w.reason,
        approvedBy: w.approvedBy,
        designators: [],
        nets: [],
      });
    }
  }

  // Catch any finding already flagged `waiverStatus === 'stale'` during audit even if waiver list wasn't passed explicitly
  for (const f of headFindings) {
    if (f.waiverStatus !== 'stale') continue;
    if (f.findingKey && accountedStaleKeys.has(f.findingKey)) continue;
    invalidated.push({
      status: 'invalidated',
      boardId: f.boardId,
      ruleId: f.ruleId,
      target: f.nets[0] || f.designators[0] || f.ruleId,
      reason: '既有豁免因证据哈希变化或跨板歧义已失效，须重新审查并签核',
      findingKey: f.findingKey,
      headEvidenceHash: f.evidenceHash,
      invalidationReason: 'stale_waiver',
      designators: f.designators,
      nets: f.nets,
    });
  }

  return { reusable, invalidated, resolvedOrNotTriggered };
}

interface BoardSlice {
  boardId: string;
  boardName?: string;
  snapshot?: ProjectSnapshot;
  findings: AuditFinding[];
  waivedFindings: WaivedFindingRecord[];
}

function extractBoardSlices(artifact: RevisionArtifact): {
  isMultiBoard: boolean;
  slices: Map<string, BoardSlice>;
  warnings: string[];
} {
  const warnings: string[] = [];
  const slices = new Map<string, BoardSlice>();
  const snap = artifact.snapshot;

  if (snap?.boards?.length) {
    for (let i = 0; i < snap.boards.length; i++) {
      const b = snap.boards[i]!;
      const bid = b.boardId?.trim();
      if (!bid) {
        const synthetic = `__missing_board_id_${i + 1}`;
        warnings.push(`${artifact.label} 多板工程中第 ${i + 1} 块板（${b.boardName || b.projectName}）缺少 boardId，无法可靠跨版对齐。`);
        slices.set(synthetic, { boardId: synthetic, boardName: b.boardName || b.projectName, snapshot: b, findings: [], waivedFindings: [] });
      } else {
        slices.set(bid, { boardId: bid, boardName: b.boardName || b.projectName, snapshot: b, findings: [], waivedFindings: [] });
      }
    }
    for (const f of artifact.findings) {
      const bid = f.boardId?.trim();
      if (bid && slices.has(bid)) {
        slices.get(bid)!.findings.push(f);
      } else if (bid) {
        warnings.push(`${artifact.label} 告警 ${f.ruleId} 引用了未知 boardId "${bid}"。`);
        const cur = slices.get(bid) ?? { boardId: bid, findings: [], waivedFindings: [] };
        cur.findings.push(f);
        slices.set(bid, cur);
      } else if (f.stage === 'GBR') {
        const first = slices.values().next().value;
        if (first) first.findings.push(f);
      } else {
        warnings.push(`${artifact.label} 多板告警 ${f.ruleId} 缺少 boardId，已归入未对齐分组。`);
        const cur = slices.get('__unscoped__') ?? { boardId: '__unscoped__', boardName: '未标注 boardId', findings: [], waivedFindings: [] };
        cur.findings.push(f);
        slices.set('__unscoped__', cur);
      }
    }
    for (const w of artifact.coverage?.waivedFindings ?? []) {
      const bid = w.boardId?.trim();
      if (bid && slices.has(bid)) slices.get(bid)!.waivedFindings.push(w);
      else if (!bid) {
        const first = slices.values().next().value;
        if (first) first.waivedFindings.push(w);
      }
    }
    return { isMultiBoard: true, slices, warnings };
  }

  // Snapshot-less JSON report may still carry multi-board boardIds on findings/waivedFindings
  const findingBoardIds = new Set<string>();
  for (const f of artifact.findings) if (f.boardId?.trim()) findingBoardIds.add(f.boardId.trim());
  for (const w of artifact.coverage?.waivedFindings ?? []) if (w.boardId?.trim()) findingBoardIds.add(w.boardId.trim());

  if (findingBoardIds.size > 1) {
    for (const bid of [...findingBoardIds].sort()) {
      slices.set(bid, { boardId: bid, boardName: bid, findings: [], waivedFindings: [] });
    }
    for (const f of artifact.findings) {
      const bid = f.boardId?.trim() || '__unscoped__';
      if (bid === '__unscoped__' && f.stage !== 'GBR') {
        warnings.push(`${artifact.label} 多板报告告警 ${f.ruleId} 缺少 boardId。`);
      }
      const targetId = bid === '__unscoped__' && f.stage === 'GBR' ? [...findingBoardIds][0]! : bid;
      const cur = slices.get(targetId) ?? { boardId: targetId, boardName: targetId, findings: [], waivedFindings: [] };
      cur.findings.push(f);
      slices.set(targetId, cur);
    }
    for (const w of artifact.coverage?.waivedFindings ?? []) {
      const bid = w.boardId?.trim() || [...findingBoardIds][0]!;
      slices.get(bid)?.waivedFindings.push(w);
    }
    return { isMultiBoard: true, slices, warnings };
  }

  const singleBoardId = snap?.boardId?.trim() || [...findingBoardIds][0] || DEFAULT_BOARD_ID;
  slices.set(singleBoardId, {
    boardId: singleBoardId,
    boardName: snap?.boardName || artifact.projectName,
    snapshot: snap,
    findings: [...artifact.findings],
    waivedFindings: [...(artifact.coverage?.waivedFindings ?? [])],
  });
  return { isMultiBoard: false, slices, warnings };
}

function summarizeSide(artifact: RevisionArtifact): RevisionSideSummary {
  const snap = artifact.snapshot;
  const hasPcb = snap?.boards?.length ? snap.boards.some(snapshotHasPcb) : snapshotHasPcb(snap);
  return {
    label: artifact.label,
    ...(artifact.sourcePath ? { sourcePath: artifact.sourcePath } : {}),
    sourceKind: artifact.sourceKind,
    projectName: artifact.projectName,
    externalTables: combinedTables(snap),
    ...(artifact.sourceHash ? { sourceHash: artifact.sourceHash } : {}),
    ...(artifact.capturedAt ? { capturedAt: artifact.capturedAt } : {}),
    offline: artifact.offline,
    snapshotAvailable: Boolean(snap),
    hasPcb,
    componentCount: snap?.components.length ?? 0,
    netCount: snap?.nets.length ?? 0,
    findingCount: artifact.findings.length,
    passedFindingKeyCount: Array.isArray(artifact.coverage?.passedFindingKeys)
      ? artifact.coverage!.passedFindingKeys!.length
      : null,
  };
}

export function computeRevisionDiff(
  base: RevisionArtifact,
  head: RevisionArtifact,
  options?: RevisionDiffOptions,
): RevisionDiffReport {
  const baseExtracted = extractBoardSlices(base);
  const headExtracted = extractBoardSlices(head);
  const isMultiBoard = baseExtracted.isMultiBoard || headExtracted.isMultiBoard;
  const warnings = [...baseExtracted.warnings, ...headExtracted.warnings];

  // If both are single-board with default or different boardIds, align directly only when neither is explicitly multi-board
  // and neither has conflicting explicit non-default boardIds.
  const baseIds = [...baseExtracted.slices.keys()];
  const headIds = [...headExtracted.slices.keys()];
  const allBoardIds = [...new Set([...baseIds, ...headIds])].sort((a, b) => a.localeCompare(b));

  const matchedBoards: BoardAlignmentInfo['matchedBoards'] = [];
  const unmatchedBaseBoards: BoardAlignmentInfo['unmatchedBaseBoards'] = [];
  const unmatchedHeadBoards: BoardAlignmentInfo['unmatchedHeadBoards'] = [];
  const boards: BoardRevisionDiff[] = [];

  const allWaivers: PolicyWaiver[] = [
    ...(options?.policy?.waivers ?? []),
    ...(head.waivers ?? []),
    ...(base.waivers ?? []),
  ];
  const headPassedKeys = new Set(head.coverage?.passedFindingKeys ?? []);

  for (const boardId of allBoardIds) {
    const bSlice = baseExtracted.slices.get(boardId);
    const hSlice = headExtracted.slices.get(boardId);

    if (bSlice && hSlice) {
      matchedBoards.push({ boardId, baseName: bSlice.boardName, headName: hSlice.boardName });
      const snapAvail = Boolean(bSlice.snapshot && hSlice.snapshot);
      let compDiff: BoardRevisionDiff['components'] = { added: [], removed: [], modified: [] };
      let pinChanges: PinRewiringChange[] = [];
      let netDiff: BoardRevisionDiff['nets'] = { added: [], removed: [], modified: [] };
      let pcbDiff: PcbRevisionDiff | undefined;
      let highRiskChanges: HighRiskChange[] = [];

      if (bSlice.snapshot && hSlice.snapshot) {
        const cp = diffComponentsAndPins(bSlice.snapshot, hSlice.snapshot);
        compDiff = cp.components;
        pinChanges = cp.pinChanges;
        netDiff = diffNets(bSlice.snapshot, hSlice.snapshot);
        pcbDiff = diffPcb(bSlice.snapshot, hSlice.snapshot);
        highRiskChanges = detectHighRiskChanges(boardId, compDiff, pinChanges, netDiff, cp.baseMerged, cp.headMerged);
      }

      const findingsDiff = classifyFindingsDiff(
        bSlice.findings,
        hSlice.findings,
        base.coverage,
        head.coverage,
        boardId,
        'matched',
      );
      const boardWaivers = isMultiBoard
        ? allWaivers.filter((w) => {
            if (!w.findingKey) return true;
            const inThisBoard =
              bSlice.findings.some((f) => f.findingKey === w.findingKey) ||
              hSlice.findings.some((f) => f.findingKey === w.findingKey) ||
              bSlice.waivedFindings.some((f) => f.findingKey === w.findingKey) ||
              hSlice.waivedFindings.some((f) => f.findingKey === w.findingKey);
            return inThisBoard;
          })
        : allWaivers;
      const waiverDiff = evaluateWaiverLinkage(
        boardWaivers,
        hSlice.findings,
        hSlice.waivedFindings,
        headPassedKeys,
        boardId,
      );

      boards.push({
        boardId,
        boardName: hSlice.boardName || bSlice.boardName,
        alignmentStatus: 'matched',
        snapshotAvailable: snapAvail,
        components: compDiff,
        pinChanges,
        nets: netDiff,
        ...(pcbDiff ? { pcb: pcbDiff } : {}),
        highRiskChanges,
        findings: findingsDiff,
        waivers: waiverDiff,
      });
    } else if (bSlice && !hSlice) {
      unmatchedBaseBoards.push({ boardId, boardName: bSlice.boardName, reason: 'missing_in_head' });
      warnings.push(`板 "${bSlice.boardName || boardId}" (boardId=${boardId}) 仅存在于 Base，在 Head 中缺失，无法完成板级对比。`);
      boards.push({
        boardId,
        boardName: bSlice.boardName,
        alignmentStatus: 'only_in_base',
        snapshotAvailable: false,
        components: { added: [], removed: [], modified: [] },
        pinChanges: [],
        nets: { added: [], removed: [], modified: [] },
        highRiskChanges: [],
        findings: classifyFindingsDiff(bSlice.findings, [], base.coverage, head.coverage, boardId, 'only_in_base'),
        waivers: { reusable: [], invalidated: [], resolvedOrNotTriggered: [] },
      });
    } else if (!bSlice && hSlice) {
      unmatchedHeadBoards.push({ boardId, boardName: hSlice.boardName, reason: 'missing_in_base' });
      warnings.push(`板 "${hSlice.boardName || boardId}" (boardId=${boardId}) 仅存在于 Head，在 Base 中缺失，其告警按新增项披露。`);
      boards.push({
        boardId,
        boardName: hSlice.boardName,
        alignmentStatus: 'only_in_head',
        snapshotAvailable: false,
        components: { added: [], removed: [], modified: [] },
        pinChanges: [],
        nets: { added: [], removed: [], modified: [] },
        highRiskChanges: [],
        findings: classifyFindingsDiff([], hSlice.findings, base.coverage, head.coverage, boardId, 'only_in_head'),
        waivers: evaluateWaiverLinkage([], hSlice.findings, hSlice.waivedFindings, headPassedKeys, boardId),
      });
    }
  }

  const aligned = unmatchedBaseBoards.length === 0 && unmatchedHeadBoards.length === 0 && warnings.length === 0;

  const aggFindings: FindingDiffClassification = {
    new: boards.flatMap((b) => b.findings.new),
    fixed: boards.flatMap((b) => b.findings.fixed),
    regressed: boards.flatMap((b) => b.findings.regressed),
    unchanged: boards.flatMap((b) => b.findings.unchanged),
    unverified: boards.flatMap((b) => b.findings.unverified),
  };

  const dedupeWaivers = (entries: WaiverDiffEntry[]) => {
    const out: WaiverDiffEntry[] = [];
    const seen = new Set<string>();
    for (const e of entries) {
      const k = `${e.status}|${e.boardId ?? ''}|${e.ruleId}|${e.findingKey ?? ''}|${e.target}|${e.waiverEvidenceHash ?? ''}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(e);
    }
    return out;
  };
  const aggWaivers: WaiverDiffSummary = {
    reusable: dedupeWaivers(boards.flatMap((b) => b.waivers.reusable)),
    invalidated: dedupeWaivers(boards.flatMap((b) => b.waivers.invalidated)),
    resolvedOrNotTriggered: dedupeWaivers(boards.flatMap((b) => b.waivers.resolvedOrNotTriggered)),
  };

  const highRiskChanges = boards.flatMap((b) => b.highRiskChanges);
  const pcbChanged = boards.some((b) => {
    const p = b.pcb;
    if (!p) return false;
    return (
      p.stackupChanged ||
      p.outlineChanged ||
      p.metrics.traceSegments.delta !== 0 ||
      p.metrics.vias.delta !== 0 ||
      p.metrics.pads.delta !== 0 ||
      p.metrics.copperAreas.delta !== 0 ||
      p.placementChanges.length > 0 ||
      p.netTraceChanges.length > 0 ||
      p.addedCopperPours.length > 0 ||
      p.removedCopperPours.length > 0
    );
  });

  const limitations: string[] = [];
  if (!base.snapshot || !head.snapshot) {
    limitations.push('至少一侧输入为无快照 JSON 扫描报告，器件/引脚/网络/PCB 几何变更与高风险拓扑标红不可用，仅执行缺陷与豁免对比。');
  }
  if (!Array.isArray(head.coverage?.passedFindingKeys)) {
    limitations.push('Head 报告缺少 coverage.passedFindingKeys，消失的基线告警已严格标为 unverified，绝不冒充 fixed。');
  }
  if (base.offline || head.offline) {
    limitations.push('本次包含离线解析输入，原生嘉立创 DRC 与格式校验未执行。');
  }

  return {
    tool: 'OhmWatch',
    version: options?.toolVersion ?? '1.2.0',
    generatedAt: new Date().toISOString(),
    base: summarizeSide(base),
    head: summarizeSide(head),
    boardAlignment: {
      isMultiBoard,
      aligned,
      matchedBoards,
      unmatchedBaseBoards,
      unmatchedHeadBoards,
      warnings,
    },
    summary: {
      componentsAdded: boards.reduce((n, b) => n + b.components.added.length, 0),
      componentsRemoved: boards.reduce((n, b) => n + b.components.removed.length, 0),
      componentsModified: boards.reduce((n, b) => n + b.components.modified.length, 0),
      pinChanges: boards.reduce((n, b) => n + b.pinChanges.length, 0),
      netsAdded: boards.reduce((n, b) => n + b.nets.added.length, 0),
      netsRemoved: boards.reduce((n, b) => n + b.nets.removed.length, 0),
      netsModified: boards.reduce((n, b) => n + b.nets.modified.length, 0),
      highRiskChanges: highRiskChanges.length,
      findings: {
        new: aggFindings.new.length,
        fixed: aggFindings.fixed.length,
        regressed: aggFindings.regressed.length,
        unchanged: aggFindings.unchanged.length,
        unverified: aggFindings.unverified.length,
      },
      waivers: {
        reusable: aggWaivers.reusable.length,
        invalidated: aggWaivers.invalidated.length,
        resolvedOrNotTriggered: aggWaivers.resolvedOrNotTriggered.length,
      },
      pcbChanged,
    },
    highRiskChanges,
    findings: aggFindings,
    waivers: aggWaivers,
    boards,
    limitations,
  };
}

function loadJsonReportArtifact(absPath: string, label: string): RevisionArtifact {
  const raw = JSON.parse(readFileSync(absPath, 'utf-8')) as Record<string, unknown>;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`无效的 JSON 报告文件：${absPath}`);
  }
  if (!Array.isArray(raw.findings)) {
    throw new Error(`JSON 文件缺少 findings 数组，无法作为扫描报告对比：${absPath}`);
  }
  const findings = raw.findings as AuditFinding[];
  const coverage = raw.coverage && typeof raw.coverage === 'object' ? (raw.coverage as AuditCoverage) : undefined;
  const activePolicy = raw.activePolicy as { policy?: BoardPolicy } | undefined;
  const waivers: PolicyWaiver[] = [
    ...(activePolicy?.policy?.waivers ?? []),
    ...((coverage?.waivedFindings ?? []).map((w) => w.waiver)),
  ];

  // ScanRecord JSON includes `snapshot`
  if (raw.snapshot && typeof raw.snapshot === 'object') {
    const snapshot = raw.snapshot as ProjectSnapshot;
    return {
      label,
      sourcePath: absPath,
      sourceKind: 'scan_record_json',
      projectName: snapshot.projectName || String(raw.projectId || basename(absPath)),
      sourceHash: typeof raw.sourceHash === 'string' ? raw.sourceHash : computeFileHash(absPath),
      capturedAt: snapshot.capturedAt || (typeof raw.createdAt === 'string' ? raw.createdAt : undefined),
      offline: raw.edaExecuted === false,
      snapshot,
      findings,
      coverage,
      waivers,
    };
  }

  // CLI `scan --json` ScanReportData JSON
  const proj = raw.project && typeof raw.project === 'object' ? (raw.project as Record<string, unknown>) : {};
  return {
    label,
    sourcePath: absPath,
    sourceKind: 'scan_report_json',
    projectName: String(proj.name || basename(absPath)),
    sourceHash: computeFileHash(absPath),
    capturedAt: typeof proj.capturedAt === 'string' ? proj.capturedAt : undefined,
    offline: raw.mode === 'offline-readonly' || proj.nativeDrcExecuted === false,
    findings,
    coverage,
    waivers,
  };
}

export async function loadRevisionArtifact(
  targetPath: string,
  label: string,
  options?: { offline?: boolean; policy?: BoardPolicy; policyPath?: string; stages?: ReviewStage[] },
): Promise<RevisionArtifact> {
  const abs = resolve(targetPath.trim());
  if (!existsSync(abs)) {
    throw new Error(`对比路径不存在 (${label})：${abs}`);
  }
  const st = statSync(abs);
  const ext = extname(abs).toLowerCase();

  if (st.isFile() && ext === '.json') {
    return loadJsonReportArtifact(abs, label);
  }

  const effectivePolicy =
    options?.policy ??
    loadEffectiveBoardPolicy({ projectPath: abs, explicitPolicyPath: options?.policyPath }).policy;

  let snapshot: ProjectSnapshot;
  let offline = Boolean(options?.offline);
  let projectRootDir: string | undefined;

  if (offline) {
    snapshot = collectOfflineSnapshotFromProject(abs);
    if (!snapshot.components.length && !snapshot.pcbPads?.length && !snapshot.pcbTraceSegments?.length) {
      throw new Error(`OFFLINE_NO_EVIDENCE: ${label} (${abs}) 未解析出器件、焊盘或走线`);
    }
    projectRootDir = st.isDirectory() ? abs : resolve(abs, '..');
  } else {
    const loaded = await collectSnapshotFromProject(abs);
    snapshot = loaded.snapshot;
    projectRootDir = loaded.projectRootDir;
  }

  const audit = runDeterministicAuditWithCoverage(snapshot, {
    stageSourcePath: abs,
    projectRootDir,
    policy: effectivePolicy,
    ...(options?.stages ? { stages: options.stages } : {}),
  });

  const sourceKind: RevisionSourceKind = st.isDirectory()
    ? 'project_dir'
    : ext === '.epro2'
      ? 'epro2'
      : ext === '.epro'
        ? 'epro'
        : ext === '.eprj3'
          ? 'eprj3'
          : isSupportedArchivePath(abs)
            ? 'epro2'
            : 'project_dir';

  const sourceHash = st.isDirectory() ? computeDirectoryHash(abs) : computeFileHash(abs);

  return {
    label,
    sourcePath: abs,
    sourceKind,
    projectName: snapshot.projectName,
    sourceHash,
    capturedAt: snapshot.capturedAt,
    offline,
    snapshot,
    findings: audit.findings,
    coverage: audit.coverage,
    waivers: effectivePolicy.waivers ?? [],
  };
}

export async function diffRevisionTargets(options: DiffTargetsOptions): Promise<RevisionDiffReport> {
  const explicitPolicy = options.policy ?? (options.policyPath ? loadEffectiveBoardPolicy({ explicitPolicyPath: options.policyPath }).policy : undefined);
  const [base, head] = await Promise.all([
    loadRevisionArtifact(options.basePath, 'base', {
      offline: options.offline,
      policy: explicitPolicy,
      policyPath: options.policyPath,
      stages: options.stages,
    }),
    loadRevisionArtifact(options.headPath, 'head', {
      offline: options.offline,
      policy: explicitPolicy,
      policyPath: options.policyPath,
      stages: options.stages,
    }),
  ]);
  return computeRevisionDiff(base, head, {
    toolVersion: options.toolVersion,
    policy: explicitPolicy,
  });
}
