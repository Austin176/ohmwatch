// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { GERBER_PARSER_VERSION, hasGeometryGaps } from '../gerber/gerberParser.ts';
import { incompletePcbGeometry } from './pcbCopperGeometry.ts';
import { indexRegion, pointInRegion } from './gerberRules.ts';
import { physicalDrillFiles, type GerberPackageSummary } from '../gerber/gerberImporter.ts';
import { isCapacitor, isFuse, isInductorOrBead, isResistor, isTantalumOrElectrolyticCapacitor } from './componentClassifiers.ts';
import { SpatialGrid2D } from './geometry2d.ts';
import type { CheckConclusion } from './ruleContract.ts';
import type { AuditFinding, Severity } from './types.ts';

export const ALL_SYNC_RULE_IDS = [
  'SYNC-SCH-PCB-COMPONENT',
  'SYNC-SCH-PCB-NETLIST',
  'SYNC-PCB-GBR-LAYERS',
  'SYNC-PCB-GBR-DRILLS',
  'SYNC-PCB-GBR-COPPER-MASK',
] as const;

export interface CrossStageProvenanceSummary {
  parserVersion: string;
  gerberExportTrust: 'verified_export_chain' | 'external_unverified_import' | 'not_applicable';
  verifiedGraphicsMatch: boolean | null;
  provenanceNote: string;
}

export interface SyncRuleExecutionResult {
  findings: AuditFinding[];
  unknownRules: Set<string>;
  naRules: Set<string>;
  provenance: CrossStageProvenanceSummary;
}

export { GERBER_PARSER_VERSION } from '../gerber/gerberParser.ts';
const MIL_TO_MM = 0.0254;
const COORD_TOL_MM = 0.05;
const PAD_TOL_MM = 0.08;
const DIAM_TOL_MM = 0.05;

const canonicalDesignator = (raw: string): string => {
  const t = raw.trim().toUpperCase();
  const m = /^([A-Z]+\d+)(?:[A-Z]|\.\d+)$/.exec(t);
  return m ? m[1] : t;
};
const isDnpComponent = (c: ProjectComponent): boolean =>
  c.addIntoBom === false || /\b(DNP|DNI|NC|DO\s*NOT\s*POPULATE)\b/.test(`${c.value ?? ''} ${c.displayName ?? ''}`.toUpperCase());
const isMechanicalOrExemptDesignator = (des: string): boolean =>
  /^(H|MH|FID|TP|HOLE|MOUNT|LOGO|NT|NET_?TIE|SHIELD|MECH)\d*/.test(des.trim().toUpperCase());
const isNetTieComponent = (c: ProjectComponent): boolean =>
  /^(NT|NET_?TIE)\d*/.test(c.designator.trim().toUpperCase()) ||
  /NET[-_ ]?TIE|SHORT[-_ ]?JUMPER/.test(`${c.partNumber ?? ''} ${c.value ?? ''} ${c.displayName ?? ''} ${c.footprint ?? ''}`.toUpperCase());
const normalizeFootprint = (fp?: string): string => (fp ?? '').trim().toUpperCase().replace(/[\s_-]+/g, '');
const normalizePin = (pin: string): string => pin.trim().toUpperCase();
const HEX_UUID_RE = /^[0-9a-f]{16,32}$/i;
const GENERIC_SCH_FP_RE = /^(SMD|SMT|TH|THT|DIP|THROUGHHOLE|CHIP|PASSIVE)$/i;

function extractFootprintFamily(raw: string): string | null {
  const s = raw.trim().toUpperCase();
  if (!s) return null;
  if (/(?:^|[^A-Z0-9])(?:SOT[-_ ]?25|SOT[-_ ]?23[-_ ]?5|TSOT[-_ ]?23[-_ ]?5)(?=$|[^A-Z0-9])/.test(s)) return 'SOT23-5';
  if (/(?:^|[^A-Z0-9])(?:SOT[-_ ]?26|SOT[-_ ]?23[-_ ]?6|TSOT[-_ ]?23[-_ ]?6)(?=$|[^A-Z0-9])/.test(s)) return 'SOT23-6';
  if (/(?:^|[^A-Z0-9])(?:SOT[-_ ]?23(?:[-_ ]?3)?)(?=$|[^A-Z0-9])/.test(s)) return 'SOT23-3';
  if (/(?:^|[^A-Z0-9])(?:ESOP|SOIC|SOP)[-_ ]?(\d+)(?:[-_ ]?EP)?(?=$|[^A-Z0-9])/.test(s)) {
    const m = /(?:ESOP|SOIC|SOP)[-_ ]?(\d+)/.exec(s);
    if (m) return `SOP${m[1]}`;
  }
  const pkg = /(?:^|[^A-Z0-9])(LQFP|TQFP|QFP|QFN|DFN|SSOP|TSSOP|MSOP|BGA|SOT|SOD|TO|SMA|SMB|SMC|DO)[-_ ]?(\d{1,4}[A-Z]?)(?=$|[^A-Z0-9])/.exec(s);
  if (pkg) return `${pkg[1]}${pkg[2]}`;
  if (/5032|L5\.0[-_ ]?W3\.2/.test(s)) return 'PKG5032';
  if (/3225|L3\.2[-_ ]?W2\.5/.test(s)) return 'PKG3225';
  if (/L1\.0[-_ ]?W0\.5/.test(s)) return 'CHIP0402';
  if (/L1\.6[-_ ]?W0\.8/.test(s)) return 'CHIP0603';
  if (/L2\.0[-_ ]?W1\.(?:25|3)/.test(s)) return 'CHIP0805';
  if (/L3\.2[-_ ]?W1\.6/.test(s)) return 'CHIP1206';
  const chip = /(?:^|[^0-9])(0201|0402|0603|0805|1206|1210|1812|2010|2512)(?:[^0-9]|$)/.exec(s);
  if (chip) return `CHIP${chip[1]}`;
  if (/(?:HDR|HEADER|PINHEADER)/.test(s)) {
    const hm = /(\d+X\d+|\d+P)/.exec(s);
    return hm ? `HDR_${hm[1]}` : 'HDR';
  }
  if (/(?:SW[-_ ]?SMD|TACT|PUSHBUTTON|SWITCH)/.test(s)) return 'SW_TACT';
  return null;
}

function areFootprintsCompatible(schFp?: string, pcbFp?: string): boolean {
  const a = (schFp ?? '').trim();
  const b = (pcbFp ?? '').trim();
  if (!a || !b) return true;
  if (HEX_UUID_RE.test(a) || HEX_UUID_RE.test(b)) return true;
  const na = normalizeFootprint(a), nb = normalizeFootprint(b);
  if (na === nb) return true;
  if (GENERIC_SCH_FP_RE.test(na)) return true;
  const fa = extractFootprintFamily(a), fb = extractFootprintFamily(b);
  if (fa && fb) return fa === fb;
  const baseA = a.split(/[_ ]+[LWH]\d/i)[0] ?? a;
  const baseB = b.split(/[_ ]+[LWH]\d/i)[0] ?? b;
  const nba = normalizeFootprint(baseA), nbb = normalizeFootprint(baseB);
  if (nba.length >= 3 && nbb.length >= 3 && (nbb.includes(nba) || nba.includes(nbb))) return true;
  // EasyEDA schematic "Supplier Footprint" often holds Chinese/generic package labels (e.g. "插件,P=2.54mm", "表贴", "Plugin") while PCB uses library descriptive name ("HDR-TH_...", "RELAY-TH_...")
  if (/^(PLUGIN|THD?|THROUGH|插件|直插)/i.test(a) && /[_-](TH|DIP|HDR)/i.test(b)) return true;
  if (/^(SMD|SMT|贴片|表贴)/i.test(a) && /[_-]SMD/i.test(b)) return true;
  return false;
}

function isSymmetricNonPolarTwoPinPassive(comp: ProjectComponent): boolean {
  if (comp.pins.length !== 2) return false;
  if (isResistor(comp) || isInductorOrBead(comp) || isFuse(comp)) return true;
  if (isCapacitor(comp) && !isTantalumOrElectrolyticCapacitor(comp)) return true;
  return false;
}

interface Pt2D { x: number; y: number; diam?: number; slotLength?: number; slotAngle?: number; plated?: boolean; explicitNpth?: boolean; layerSide?: 'top' | 'bottom'; netName?: string; }
interface RigidTransform { name: string; apply: (x: number, y: number) => { x: number; y: number }; dx: number; dy: number; }

// Full 8-element dihedral group D4 of 90-degree rotations and reflections
const BASE_TRANSFORMS: Array<{ name: string; fn: (x: number, y: number) => { x: number; y: number } }> = [
  { name: 'identity', fn: (x, y) => ({ x, y }) },
  { name: 'rot90', fn: (x, y) => ({ x: -y, y: x }) },
  { name: 'rot180', fn: (x, y) => ({ x: -x, y: -y }) },
  { name: 'rot270', fn: (x, y) => ({ x: y, y: -x }) },
  { name: 'mirrorX', fn: (x, y) => ({ x: -x, y }) },
  { name: 'mirrorY', fn: (x, y) => ({ x, y: -y }) },
  { name: 'transpose', fn: (x, y) => ({ x: y, y: x }) },
  { name: 'antiTranspose', fn: (x, y) => ({ x: -y, y: -x }) },
];

function buildPtGrid(pts: Pt2D[], cellMm: number): SpatialGrid2D {
  const g = new SpatialGrid2D(Math.max(0.25, cellMm), pts.length);
  for (let i = 0; i < pts.length; i++) g.insert(i, pts[i].x, pts[i].y, pts[i].x, pts[i].y);
  return g;
}

function matchPointsWithTransform(
  pcbPts: Pt2D[],
  gbrPts: Pt2D[],
  gbrGrid: SpatialGrid2D,
  apply: (x: number, y: number) => { x: number; y: number },
  tolMm: number,
) {
  const usedGbr = new Uint8Array(gbrPts.length);
  const unmatchedPcb: Pt2D[] = [];
  const diamMismatches: Array<{ pcb: Pt2D; gbr: Pt2D }> = [];
  let matchedCount = 0;
  let totalErr = 0;
  const tolSq = tolMm * tolMm;

  for (const p of pcbPts) {
    const { x: tx, y: ty } = apply(p.x, p.y);
    let bestIdx = -1;
    let bestSq = Infinity;
    gbrGrid.query(tx - tolMm, ty - tolMm, tx + tolMm, ty + tolMm, (j) => {
      if (usedGbr[j]) return;
      const g = gbrPts[j];
      if (p.plated !== undefined && g.plated !== undefined && p.plated !== g.plated) return;
      if ((p.slotLength === undefined) !== (g.slotLength === undefined)) return;
      if (p.slotLength !== undefined && g.slotLength !== undefined) {
        if (Math.abs(p.slotLength - g.slotLength) > DIAM_TOL_MM) return;
        if (p.slotAngle !== undefined && g.slotAngle !== undefined) {
          const end = apply(p.x + Math.cos(p.slotAngle), p.y + Math.sin(p.slotAngle));
          const angle = Math.atan2(end.y - ty, end.x - tx);
          if (Math.abs(Math.sin(angle - g.slotAngle)) * (p.slotLength - (p.diam ?? 0)) / 2 > tolMm) return;
        }
      }
      if (p.layerSide && g.layerSide && p.layerSide !== g.layerSide) return;
      const dx = tx - g.x;
      const dy = ty - g.y;
      const sq = dx * dx + dy * dy;
      if (sq <= tolSq && sq < bestSq) {
        bestSq = sq;
        bestIdx = j;
      }
    });
    if (bestIdx >= 0) {
      usedGbr[bestIdx] = 1;
      matchedCount += 1;
      totalErr += Math.sqrt(bestSq);
      const g = gbrPts[bestIdx];
      if (p.diam !== undefined && g.diam !== undefined && Math.abs(p.diam - g.diam) > DIAM_TOL_MM) {
        diamMismatches.push({ pcb: p, gbr: g });
      }
    } else {
      unmatchedPcb.push(p);
    }
  }
  const unmatchedGbr = gbrPts.filter((_, i) => !usedGbr[i]);
  return { matchedCount, totalErr, unmatchedPcb, unmatchedGbr, diamMismatches };
}

function findBestRigidAlignment(pcbPts: Pt2D[], gbrPts: Pt2D[], tolMm: number) {
  const idTransform: RigidTransform = { name: 'identity', apply: (x, y) => ({ x, y }), dx: 0, dy: 0 };
  if (pcbPts.length === 0 || gbrPts.length === 0) {
    return { transform: idTransform, matchedCount: 0, unmatchedPcb: pcbPts, unmatchedGbr: gbrPts, diamMismatches: [] as Array<{ pcb: Pt2D; gbr: Pt2D }> };
  }

  const gbrGrid = buildPtGrid(gbrPts, Math.max(0.5, tolMm * 4));
  let best: {
    transform: RigidTransform;
    matchedCount: number;
    totalErr: number;
    unmatchedPcb: Pt2D[];
    unmatchedGbr: Pt2D[];
    diamMismatches: Array<{ pcb: Pt2D; gbr: Pt2D }>;
  } | null = null;

  const evalCandidate = (base: (typeof BASE_TRANSFORMS)[number], dx: number, dy: number): boolean => {
    const apply = (x: number, y: number) => {
      const r = base.fn(x, y);
      return { x: r.x + dx, y: r.y + dy };
    };
    const res = matchPointsWithTransform(pcbPts, gbrPts, gbrGrid, apply, tolMm);
    if (!best || res.matchedCount > best.matchedCount || (res.matchedCount === best.matchedCount && res.totalErr < best.totalErr)) {
      best = { transform: { name: base.name, apply, dx, dy }, ...res };
    }
    return best.matchedCount === pcbPts.length && best.unmatchedGbr.length === 0 && best.totalErr < 1e-4 * pcbPts.length;
  };

  const gbrCx = gbrPts.reduce((s, p) => s + p.x, 0) / gbrPts.length;
  const gbrCy = gbrPts.reduce((s, p) => s + p.y, 0) / gbrPts.length;
  const anchorPcb = pcbPts.slice(0, Math.min(3, pcbPts.length));
  const anchorGbr = gbrPts.slice(0, Math.min(6, gbrPts.length));

  outer: for (const base of BASE_TRANSFORMS) {
    let sumX = 0, sumY = 0;
    for (const p of pcbPts) {
      const tp = base.fn(p.x, p.y);
      sumX += tp.x;
      sumY += tp.y;
    }
    if (evalCandidate(base, gbrCx - sumX / pcbPts.length, gbrCy - sumY / pcbPts.length)) break;
    for (const ap of anchorPcb) {
      const tap = base.fn(ap.x, ap.y);
      for (const ag of anchorGbr) {
        if (evalCandidate(base, ag.x - tap.x, ag.y - tap.y)) break outer;
      }
    }
  }
  return best!;
}

/**
 * Execute Stage 06 Cross-Stage Consistency Checks (SCH<->PCB and PCB<->GBR).
 */
export function runCrossStageSyncRules(
  snapshot: ProjectSnapshot,
  options?: { expectedPcbHash?: string; verifiedExportChainPcbHash?: string },
): SyncRuleExecutionResult {
  const findings: AuditFinding[] = [];
  const unknownRules = new Set<string>();
  const naRules = new Set<string>();

  const pushFinding = (
    ruleId: string,
    conclusion: CheckConclusion,
    severity: Severity,
    title: string,
    evidence: string,
    suggestion: string,
    designators: string[] = [],
    nets: string[] = [],
  ) => findings.push({ ruleId, stage: 'SYNC', conclusion, category: 'dfm', severity, title, designators, nets, evidence, suggestion, autoFixable: false });

  const partial = incompletePcbGeometry(snapshot);
  const hasSch = snapshot.components.length > 0;
  const coverage = snapshot.coverage;
  const badSch = snapshot.schDocumentState === 'unknown' || !!coverage && coverage.pagesScanned < coverage.pagesTotal;
  const badPcb = snapshot.pcbDrcState === 'unknown' || !!coverage && coverage.boardsScanned < coverage.boardsTotal;
  let endpointNote = '';
  const hasPcb =
    snapshot.pcbDrcState !== 'empty' ||
    Boolean(snapshot.pcbRouting?.hasRouting || snapshot.pcbPadDrills?.length || snapshot.pcbDrillIssues?.length) ||
    Boolean(snapshot.pcbComponents?.length || snapshot.pcbPads?.length || snapshot.pcbVias?.length || snapshot.pcbTraceSegments?.length);
  const gbrPkg = snapshot.gerberData?.packageData as GerberPackageSummary | undefined;
  const hasGbr = Boolean(gbrPkg && gbrPkg.parsed && gbrPkg.securityIssues.length === 0);

  // Part 1: SCH <-> PCB Consistency
  if (badSch || badPcb || !hasSch || !hasPcb) {
    const blocked = badSch || badPcb ? unknownRules : naRules;
    blocked.add('SYNC-SCH-PCB-COMPONENT');
    blocked.add('SYNC-SCH-PCB-NETLIST');
  }
  if ((hasSch || badSch) && (hasPcb || badPcb)) {
    const uncertainDesSet = new Set(
      snapshot.netlistSource !== 'jlceda_netlist_v2'
        ? (snapshot.uncertainDesignators ?? []).map((d) => canonicalDesignator(d))
        : [],
    );
    const schByDes = new Map<string, { designator: string; dnp: boolean; netTie: boolean; symmetricTwoPin: boolean; footprint?: string; pinNumbers: Set<string>; wiredPins: Map<string, string> }>();
    for (const comp of snapshot.components) {
      const des = canonicalDesignator(comp.designator);
      if (!des) continue;
      let rec = schByDes.get(des);
      if (!rec) {
        rec = {
          designator: des,
          dnp: isDnpComponent(comp),
          netTie: isNetTieComponent(comp),
          symmetricTwoPin: isSymmetricNonPolarTwoPinPassive(comp),
          footprint: comp.libraryFootprint || comp.footprint,
          pinNumbers: new Set(),
          wiredPins: new Map(),
        };
        schByDes.set(des, rec);
      } else {
        rec.dnp = rec.dnp && isDnpComponent(comp);
        rec.netTie = rec.netTie || isNetTieComponent(comp);
        rec.symmetricTwoPin = false;
        rec.footprint ||= comp.libraryFootprint || comp.footprint;
      }
      for (const pin of comp.pins) {
        rec.pinNumbers.add(normalizePin(pin.number));
        const net = pin.net?.trim();
        if (net) rec.wiredPins.set(normalizePin(pin.number), net);
      }
    }

    const netTiePairs: Array<{ netA: string; netB: string }> = [];
    for (const rec of schByDes.values()) {
      if (!rec.netTie) continue;
      const nets = Array.from(new Set(rec.wiredPins.values()));
      for (let i = 0; i < nets.length; i++) {
        for (let j = i + 1; j < nets.length; j++) netTiePairs.push({ netA: nets[i], netB: nets[j] });
      }
    }

    // 1A. SYNC-SCH-PCB-COMPONENT
    const pcbComps = snapshot.pcbComponents ?? [];
    if (partial.components || pcbComps.length === 0) {
      unknownRules.add('SYNC-SCH-PCB-COMPONENT');
    }
    if (pcbComps.length) {
      const pcbByDes = new Map(pcbComps.map((pc) => [canonicalDesignator(pc.designator), pc]));
      const missingBom: string[] = [];
      const missingDnpWired: string[] = [];
      const footprintMismatches: string[] = [];
      const footprintReviews: string[] = [];
      const padNumbers = new Map<string, Set<string>>();
      for (const pad of snapshot.pcbPads ?? []) {
        const des = canonicalDesignator(pad.designator);
        let numbers = padNumbers.get(des);
        if (!numbers) padNumbers.set(des, numbers = new Set());
        numbers.add(normalizePin(pad.pinNumber));
      }

      for (const [des, schRec] of schByDes.entries()) {
        if (isMechanicalOrExemptDesignator(des)) continue;
        const pc = pcbByDes.get(des);
        if (!pc) {
          if (badPcb || partial.components) continue;
          if (schRec.dnp) { if (schRec.wiredPins.size > 0) missingDnpWired.push(des); }
          else missingBom.push(des);
          continue;
        }
        if (schRec.footprint && pc.footprint && !areFootprintsCompatible(schRec.footprint, pc.footprint)) {
          const numbers = padNumbers.get(des);
          const namedFamilyConflict = extractFootprintFamily(schRec.footprint) && extractFootprintFamily(pc.footprint);
          const review = snapshot.netlistSource === 'epro2_schema' && !namedFamilyConflict &&
            numbers && numbers.size > 1 && schRec.pinNumbers.size === numbers.size &&
            [...schRec.pinNumbers].every(pin => pin && numbers.has(pin));
          (review ? footprintReviews : footprintMismatches).push(`${des}(SCH:${schRec.footprint} ≠ PCB:${pc.footprint})`);
        }
      }

      const hasPcbPadData = padNumbers.size > 0;
      const unexpectedExtra: string[] = [];
      for (const [des, pc] of pcbByDes.entries()) {
        if (isMechanicalOrExemptDesignator(des)) continue;
        if (!pc.footprint?.trim() && ((hasPcbPadData && !padNumbers.has(des)) || !/^[A-Z]{1,8}(\d+|\?)/i.test(des))) {
          continue;
        }
        if (!badSch && !schByDes.has(des)) unexpectedExtra.push(des);
      }

      const unnamed = Number(snapshot.offlineCoverageWarnings?.find(w => /^PCB_UNNAMED_PLACEMENTS:\d+$/.test(w))?.split(':')[1] ?? 0);
      const sparse = pcbByDes.size === 1 && missingBom.length >= 10;
      if (missingBom.length && (unnamed >= missingBom.length || sparse)) {
        pushFinding('SYNC-SCH-PCB-COMPONENT', 'RISK', 'high',
          `SCH→PCB 位号覆盖不足（${missingBom.length} 个待核对）`,
          `PCB 可识别位号 ${pcbByDes.size} 个，无位号实例 ${unnamed} 个。无法确认 [${missingBom.join(', ')}] 是否漏放。`,
          '检查布局导入进度及位号属性，再从完整工程复核。', missingBom);
      } else if (missingBom.length > 0) {
        pushFinding('SYNC-SCH-PCB-COMPONENT', 'FAIL', 'critical',
          `SCH→PCB 器件遗漏：${missingBom.length} 个原理图器件未出现在 PCB`,
          `原理图 BOM 器件 [${missingBom.join(', ')}] 在 PCB 布局中缺失（已合并多单元符号）。`,
          '在 EDA 中执行“从原理图更新 PCB（Update PCB from Schematic）”，补齐遗漏器件并重新布局布线。', missingBom);
      }
      if (missingDnpWired.length > 0) {
        pushFinding('SYNC-SCH-PCB-COMPONENT', 'RISK', 'medium',
          `DNP 器件未在 PCB 保留裸板焊盘：${missingDnpWired.join(', ')}`,
          `原理图标记为 DNP 的器件 [${missingDnpWired.join(', ')}] 存在有效电气连线但未放置在 PCB 上；DNP 不默认等同于移除裸板焊盘。`,
          '确认是否刻意移除裸板占位焊盘；如需预留调试/选焊位，请在 PCB 中保留对应封装焊盘。', missingDnpWired);
      }
      if (unexpectedExtra.length > 0) {
        pushFinding('SYNC-SCH-PCB-COMPONENT', 'FAIL', 'high',
          `PCB 存在原理图未声明的意外器件：${unexpectedExtra.join(', ')}`,
          `PCB 中包含 [${unexpectedExtra.join(', ')}]（已豁免定位孔/测试点/Mark点/NetTie），但原理图中不存在对应位号，疑似旧版 PCB 残留或未同步删件。`,
          '核对原理图与 PCB 同步状态，删除残留器件或反向同步至原理图。', unexpectedExtra);
      }
      if (footprintReviews.length) {
        pushFinding('SYNC-SCH-PCB-COMPONENT', 'RISK', 'medium',
          '封装名称不同，需核实尺寸与方向',
          `引脚编号集合一致，名称不足以判定封装冲突：${footprintReviews.join('；')}。`,
          '逐脚核对焊盘位置、间距与器件方向。', footprintReviews.map(s => s.split('(')[0]));
      }
      if (footprintMismatches.length > 0) {
        pushFinding('SYNC-SCH-PCB-COMPONENT', 'FAIL', 'high',
          `SCH↔PCB 封装不匹配（${footprintMismatches.length} 处）`,
          `以下器件的原理图封装与 PCB 实体封装不一致：${footprintMismatches.join('；')}。`,
          '统一原理图与 PCB 封装定义后重新更新 PCB 并校验焊盘引脚顺序。', footprintMismatches.map((s) => s.split('(')[0]));
      }
    }

    // 1B. SYNC-SCH-PCB-NETLIST
    const pcbPads = snapshot.pcbPads ?? [];
    if (partial.pads || pcbPads.length === 0) unknownRules.add('SYNC-SCH-PCB-NETLIST');
    {
      const epToSchNet = new Map<string, string>();
      const schNetToEps = new Map<string, string[]>();
      for (const [des, rec] of schByDes.entries()) {
        if (uncertainDesSet.has(des)) continue;
        for (const [pin, net] of rec.wiredPins.entries()) {
          const ep = `${des}.${pin}`;
          epToSchNet.set(ep, net);
          let list = schNetToEps.get(net);
          if (!list) schNetToEps.set(net, (list = []));
          list.push(ep);
        }
      }

      // Align non-polarized symmetric 2-pin passives when PCB swaps pad 1 <-> 2 with identical unordered net multiset
      const pcbPadsByDes = new Map<string, Array<{ pin: string; net: string }>>();
      for (const pad of pcbPads) {
        const pNet = (pad.net ?? '').trim();
        const des = canonicalDesignator(pad.designator);
        if (!pNet || !des || uncertainDesSet.has(des)) continue;
        const arr = pcbPadsByDes.get(des) ?? [];
        arr.push({ pin: normalizePin(pad.pinNumber), net: pNet });
        pcbPadsByDes.set(des, arr);
      }

      const epToPcbNet = new Map<string, string>();
      const pcbNetToEps = new Map<string, string[]>();
      for (const [des, padsOfDes] of pcbPadsByDes.entries()) {
        const schRec = schByDes.get(des);
        if ((badPcb || partial.pads) && schRec?.symmetricTwoPin && padsOfDes.length < 2) continue;
        let mappedPads = padsOfDes;
        if (schRec?.symmetricTwoPin && schRec.wiredPins.size === 2 && padsOfDes.length === 2) {
          const schEntries = [...schRec.wiredPins.entries()];
          const [sp1, sn1] = schEntries[0]!;
          const [sp2, sn2] = schEntries[1]!;
          const pn1 = padsOfDes[0]!.net;
          const pn2 = padsOfDes[1]!.net;
          const directSame =
            (padsOfDes[0]!.pin === sp1 && pn1 === sn1 && padsOfDes[1]!.pin === sp2 && pn2 === sn2) ||
            (padsOfDes[1]!.pin === sp1 && pn2 === sn1 && padsOfDes[0]!.pin === sp2 && pn1 === sn2);
          const swappedSame = !directSame && ((pn1 === sn2 && pn2 === sn1) || (pn1 === sn1 && pn2 === sn2));
          if (swappedSame) {
            mappedPads = [
              { pin: sp1, net: sn1 },
              { pin: sp2, net: sn2 },
            ];
          }
        }
        for (const pad of mappedPads) {
          const ep = `${des}.${pad.pin}`;
          epToPcbNet.set(ep, pad.net);
          let list = pcbNetToEps.get(pad.net);
          if (!list) pcbNetToEps.set(pad.net, (list = []));
          list.push(ep);
        }
      }

      let comparable = 0;
      for (const ep of epToSchNet.keys()) {
        if (epToPcbNet.has(ep)) comparable++;
        else {
          const rec = schByDes.get(ep.slice(0, ep.lastIndexOf('.')));
          if (!rec?.netTie && !rec?.dnp) unknownRules.add('SYNC-SCH-PCB-NETLIST');
        }
      }
      if (!comparable || uncertainDesSet.size) unknownRules.add('SYNC-SCH-PCB-NETLIST');
      endpointNote = ` SCH↔PCB 有网名且可比的原理图端点 ${comparable}/${epToSchNet.size}。`;
      if (badSch || badPcb) endpointNote += '源文件不完整，未据缺失记录推断同步通过。';

      const isBridgedByNetTie = (a: string, b: string): boolean =>
        netTiePairs.some((p) => (p.netA === a && p.netB === b) || (p.netA === b && p.netB === a));

      const splitNetDetails: string[] = [];
      for (const [schNet, eps] of schNetToEps.entries()) {
        const mapped = new Map<string, string[]>();
        for (const ep of eps) {
          const pNet = epToPcbNet.get(ep);
          if (!pNet) continue;
          let arr = mapped.get(pNet);
          if (!arr) mapped.set(pNet, (arr = []));
          arr.push(ep);
        }
        if (mapped.size > 1) {
          splitNetDetails.push(`SCH:${schNet} → ${Array.from(mapped.entries()).map(([pn, l]) => `${pn}[${l.join(',')}]`).join(' ≠ ')}`);
        }
      }

      // Only undo BoardNets scope qualification inside a matching PCB group.
      // Literal user labels containing @P and split-net checks keep their identity.
      const scoped = new Map<string, string>();
      for (const net of snapshot.nets) {
        if ('sourceLabel' in net && typeof net.sourceLabel === 'string' &&
            net.name.startsWith(net.sourceLabel + '@') && /@P\d+_*$/.test(net.name)) scoped.set(net.name, net.sourceLabel);
      }
      const mergePeers = new Map<string, Set<string>>();
      for (const net of snapshot.nets) {
        if ('mergePeers' in net && Array.isArray(net.mergePeers)) mergePeers.set(net.name, new Set(net.mergePeers));
      }
      const reviewMerges: string[] = [];
      const shortNetDetails: string[] = [];
      for (const [pcbNet, eps] of pcbNetToEps.entries()) {
        const schGroups = new Map<string, string[]>();
        for (const ep of eps) {
          const original = epToSchNet.get(ep);
          const sNet = original && scoped.get(original) === pcbNet ? pcbNet : original;
          if (!sNet) continue;
          let arr = schGroups.get(sNet);
          if (!arr) schGroups.set(sNet, (arr = []));
          arr.push(ep);
        }
        // Only qualify endpoints relative to a present anchor. A third, unrelated
        // net in the same PCB group must still fail, as must every actual split.
        if (schGroups.has(pcbNet)) {
          for (const [name, ends] of schGroups) {
            const peers = mergePeers.get(name);
            if (name === pcbNet || !(peers?.has(pcbNet) || peers?.has(''))) continue;
            reviewMerges.push(`${name}[${ends.join(',')}] → PCB:${pcbNet}`);
            schGroups.delete(name);
          }
        }
        const distinct = Array.from(schGroups.keys());
        if (distinct.length > 1) {
          let illegal = false;
          for (let i = 0; i < distinct.length && !illegal; i++) {
            for (let j = i + 1; j < distinct.length; j++) {
              if (!isBridgedByNetTie(distinct[i], distinct[j])) { illegal = true; break; }
            }
          }
          if (illegal) {
            shortNetDetails.push(`PCB:${pcbNet} 合并了 ${distinct.map((sn) => `${sn}[${schGroups.get(sn)!.join(',')}]`).join(' ⇄ ')}`);
          }
        }
      }

      if (splitNetDetails.length > 0) {
        pushFinding('SYNC-SCH-PCB-NETLIST', 'FAIL', 'critical',
          `SCH↔PCB 端点拓扑断裂（${splitNetDetails.length} 组同网端点在 PCB 分裂）`,
          `按端点集合拓扑比对（与网络改名无关），以下原理图同网引脚在 PCB 中落入不同网络：${splitNetDetails.slice(0, 5).join('；')}。`,
          '重新从原理图同步网表到 PCB 并检查断线/改名冲突，消除未连接分裂网络。');
      }
      if (reviewMerges.length) {
        pushFinding('SYNC-SCH-PCB-NETLIST', 'RISK', 'medium',
          '原理图网络合并需复核',
          `离线解析遇到短接符号、同线异名或无名网络标记：${reviewMerges.join('；')}。`,
          '核对短接意图与原生网表，再执行 DRC。');
      }
      if (shortNetDetails.length > 0) {
        pushFinding('SYNC-SCH-PCB-NETLIST', 'FAIL', 'critical',
          `SCH↔PCB 意外短路（${shortNetDetails.length} 组不同原理图网络在 PCB 被合并）`,
          `按端点集合拓扑比对（已豁免合法 Net Tie），以下原理图独立网络在 PCB 中被短接到同一网络：${shortNetDetails.slice(0, 5).join('；')}。`,
          '排查 PCB 误连网络或旧版网表残留，修正后重新运行 DRC 与跨阶段同步检查。');
      }
      if ((snapshot.pcbRouting?.unroutedRatlineCount ?? 0) > 0) {
        pushFinding('SYNC-SCH-PCB-NETLIST', 'FAIL', 'high',
          `PCB 存在 ${snapshot.pcbRouting!.unroutedRatlineCount} 条未布通飞线（Ratlines）`,
          `PCB 仍残留 ${snapshot.pcbRouting!.unroutedRatlineCount} 条未完成布线连接。`,
          '完成全部未布通飞线并复查覆铜连接。');
      }
    }
  }

  // Part 2: PCB <-> GBR Consistency
  let verifiedGraphicsMatch: boolean | null = null;
  if (badPcb || !hasPcb || !hasGbr || !gbrPkg) {
    const blocked = (badPcb || hasPcb) && gbrPkg ? unknownRules : naRules;
    blocked.add('SYNC-PCB-GBR-LAYERS');
    blocked.add('SYNC-PCB-GBR-DRILLS');
    blocked.add('SYNC-PCB-GBR-COPPER-MASK');
  } else {
    verifiedGraphicsMatch = true;
    const pcbLayerSet = new Set((snapshot.pcbTraceSegments ?? []).map((s) => s.layer));
    const pcbLayerCount = snapshot.pcbStackup?.layerCount ?? (pcbLayerSet.size > 0 ? Math.max(2, pcbLayerSet.size) : undefined);

    const ambiguousLayers = gbrPkg.files.some(f => f.ambiguousRole);
    if (!pcbLayerCount || ambiguousLayers) {
      unknownRules.add('SYNC-PCB-GBR-LAYERS');
    } else if (pcbLayerCount !== gbrPkg.copperLayerCount) {
      verifiedGraphicsMatch = false;
      pushFinding('SYNC-PCB-GBR-LAYERS', 'FAIL', 'critical',
        `PCB↔Gerber 铜层数不一致（PCB ${pcbLayerCount} 层 ≠ Gerber ${gbrPkg.copperLayerCount} 层）`,
        `PCB 叠层声明 ${pcbLayerCount} 层铜箔，但 Gerber 制造包实际包含 ${gbrPkg.copperLayerCount} 层铜箔（疑似漏导内电层或版本混用）。`,
        '核对 Gerber 导出层配置，确保全部信号层与内电层完整导出并与当前 PCB 版本匹配。');
    }

    const pcbDrills: Pt2D[] = [];
    for (const v of snapshot.pcbVias ?? []) pcbDrills.push({ x: v.xMil * MIL_TO_MM, y: v.yMil * MIL_TO_MM, diam: v.holeDiameterMil * MIL_TO_MM, plated: true });
    for (const p of snapshot.pcbPadDrills ?? snapshot.pcbPads ?? []) {
      if (!p.drillMil || p.drillMil <= 0) continue;
      if (p.slotLengthMil && p.slotAngleDeg === undefined) unknownRules.add('SYNC-PCB-GBR-DRILLS');
      pcbDrills.push({
        x: p.xMil * MIL_TO_MM, y: p.yMil * MIL_TO_MM, diam: p.drillMil * MIL_TO_MM,
        slotLength: p.slotLengthMil ? p.slotLengthMil * MIL_TO_MM : undefined,
        slotAngle: p.slotAngleDeg !== undefined ? p.slotAngleDeg * Math.PI / 180 : undefined,
      });
    }

    const gbrDrills: Pt2D[] = [];
    const incompleteDrills: string[] = [];
    for (const f of physicalDrillFiles(gbrPkg)) {
      const exc = f.excellon!;
      if (hasGeometryGaps(exc)) {
        incompleteDrills.push(`${f.relativePath} (${exc.errors?.[0] ?? exc.unsupportedFeatures?.[0] ?? '缺少单位'})`);
        continue;
      }
      for (const h of exc.hits) gbrDrills.push({ x: h.xMm, y: h.yMm, diam: h.diameterMm, plated: h.plated,
        explicitNpth: !exc.plated && (exc.platedSource === 'type_comment' || exc.platedSource === 'x2_attribute' || exc.platedSource === 'gbrjob') });
      for (const s of exc.slots) gbrDrills.push({
        x: (s.x1Mm + s.x2Mm) / 2, y: (s.y1Mm + s.y2Mm) / 2, diam: s.widthMm, plated: s.plated,
        slotLength: s.lengthMm, slotAngle: Math.atan2(s.y2Mm - s.y1Mm, s.x2Mm - s.x1Mm),
      });
    }

    let alignedTransform: RigidTransform | undefined;
    // Partial geometry cannot prove absence, or provide a reliable transform
    // for the independent pad/mask comparison below.
    if (incompleteDrills.length) {
      unknownRules.add('SYNC-PCB-GBR-DRILLS');
      pushFinding('SYNC-PCB-GBR-DRILLS', 'UNKNOWN', 'medium', '钻孔制造数据不完整，无法核实孔位与数量',
        incompleteDrills.slice(0, 5).join('；'), '核实钻孔单位、格式、镀层与未支持的加工指令，重新导出后再比对。');
    } else if (partial.drills) {
      unknownRules.add('SYNC-PCB-GBR-DRILLS');
    } else if (pcbDrills.length === 0 && gbrDrills.length === 0) {
      naRules.add('SYNC-PCB-GBR-DRILLS');
    } else if (pcbDrills.length === 0 || gbrDrills.length === 0) {
      verifiedGraphicsMatch = false;
      pushFinding('SYNC-PCB-GBR-DRILLS', 'FAIL', 'critical',
        `PCB↔Gerber 钻孔数据严重缺失（PCB ${pcbDrills.length} 孔 vs Gerber ${gbrDrills.length} 孔）`,
        `PCB 含 ${pcbDrills.length} 个过孔/插件孔，而 Gerber Excellon 含 ${gbrDrills.length} 个钻孔，疑似漏导钻孔文件或版本错配。`,
        '从当前 PCB 版本重新导出完整 PTH/NPTH Excellon 钻孔文件。');
    } else {
      const align = findBestRigidAlignment(pcbDrills, gbrDrills, COORD_TOL_MM);
      alignedTransform = align.transform;
      // Corroborate NPTH geometry only after registration. A circular FILL alone
      // cannot establish manufacturing intent or justify a passing result.
      if (snapshot.pcbRoundCutouts?.length && align.matchedCount === 0) unknownRules.add('SYNC-PCB-GBR-DRILLS');
      if (snapshot.pcbRoundCutouts?.length && align.matchedCount > 0) {
        const holes = snapshot.pcbRoundCutouts.map(h => ({
          ...align.transform.apply(h.xMil * MIL_TO_MM, h.yMil * MIL_TO_MM), diam: h.diameterMil * MIL_TO_MM,
        }));
        if (align.matchedCount < 2) unknownRules.add('SYNC-PCB-GBR-DRILLS');
        align.unmatchedGbr = align.unmatchedGbr.filter(g => {
          if (g.plated !== false || g.slotLength !== undefined || g.diam === undefined) return true;
          const i = holes.findIndex(h => Math.hypot(g.x - h.x, g.y - h.y) <= COORD_TOL_MM && Math.abs(g.diam! - h.diam) <= DIAM_TOL_MM);
          if (i < 0) return true;
          if (!g.explicitNpth || holes.some((h, j) => j !== i && Math.hypot(g.x - h.x, g.y - h.y) <= COORD_TOL_MM &&
              Math.abs(g.diam! - h.diam) <= DIAM_TOL_MM)) unknownRules.add('SYNC-PCB-GBR-DRILLS');
          holes.splice(i, 1);
          return false;
        });
        if (holes.length) unknownRules.add('SYNC-PCB-GBR-DRILLS');
      }
      if (align.unmatchedPcb.length > 0 || align.unmatchedGbr.length > 0) {
        verifiedGraphicsMatch = false;
        pushFinding('SYNC-PCB-GBR-DRILLS', 'FAIL', 'critical',
          `PCB↔Gerber 钻孔坐标/数量不一致（已容忍原点平移、旋转与 ±${COORD_TOL_MM}mm 精度）`,
          `最佳刚体对齐（${align.transform.name}, Δx=${align.transform.dx.toFixed(2)}mm, Δy=${align.transform.dy.toFixed(2)}mm）后：匹配 ${align.matchedCount} 孔，PCB 未匹配 ${align.unmatchedPcb.length} 孔，Gerber 多余 ${align.unmatchedGbr.length} 孔（疑似 Gerber 与 PCB 版本混用或钻孔偏移）。`,
          '基于最新 PCB 重新导出全部 Gerber 与钻孔文件，禁止混用旧版制造包。');
      }
      if (align.diamMismatches.length > 0) {
        verifiedGraphicsMatch = false;
        const first = align.diamMismatches[0];
        pushFinding('SYNC-PCB-GBR-DRILLS', 'FAIL', 'high',
          `PCB↔Gerber 钻孔孔径不一致（${align.diamMismatches.length} 处超 ±${DIAM_TOL_MM}mm 容差）`,
          `首个孔径差异：PCB 孔径 ${first.pcb.diam?.toFixed(3)}mm vs Gerber 孔径 ${first.gbr.diam?.toFixed(3)}mm @ (${first.gbr.x.toFixed(2)}mm, ${first.gbr.y.toFixed(2)}mm)。`,
          '核对钻孔刀具表（Tool Table）单位及缩放设置并重新导出。');
      }
    }

    const pcbPadPts: Pt2D[] = (snapshot.pcbPads ?? []).map((p) => ({
      x: p.xMil * MIL_TO_MM,
      y: p.yMil * MIL_TO_MM,
      layerSide: p.layer === 2 ? 'bottom' : 'top',
      netName: p.net || undefined,
    }));
    const gbrCuPads: Pt2D[] = [];
    const gbrMaskPads: Pt2D[] = [];
    const uncertainMaskSides = new Set<string>();
    let incompleteCopper = ambiguousLayers;
    const maskRegions: { side: string; geometry: ReturnType<typeof indexRegion> }[] = [];
    for (const f of gbrPkg.files) {
      if (!f.gerber) continue;
      if (f.role === 'copper_top' || f.role === 'copper_bottom') {
        if (hasGeometryGaps(f.gerber) || f.gerber.hasNegativePolarity) { incompleteCopper = true; continue; }
        const side = f.role === 'copper_bottom' ? 'bottom' : 'top';
        for (const fl of f.gerber.flashes) if (fl.polarity === 'dark') gbrCuPads.push({ x: fl.xMm, y: fl.yMm, layerSide: side, netName: fl.netName });
      } else if (f.role === 'soldermask_top' || f.role === 'soldermask_bottom') {
        const side = f.role === 'soldermask_bottom' ? 'bottom' : 'top';
        if (f.gerber.hasNegativePolarity || hasGeometryGaps(f.gerber)) {
          unknownRules.add('SYNC-PCB-GBR-COPPER-MASK');
          uncertainMaskSides.add(side);
          continue;
        }
        for (const reg of f.gerber.regions) {
          if (reg.polarity === 'dark' && reg.points.length >= 3) maskRegions.push({ side, geometry: indexRegion(reg) });
        }
        for (const fl of f.gerber.flashes) if (fl.polarity === 'dark') gbrMaskPads.push({ x: fl.xMm, y: fl.yMm, layerSide: side });
      }
    }

    if (partial.pads || incompleteCopper || pcbPadPts.length === 0 || gbrCuPads.length === 0) {
      unknownRules.add('SYNC-PCB-GBR-COPPER-MASK');
    } else {
      const padAlign = alignedTransform
        ? { ...matchPointsWithTransform(pcbPadPts, gbrCuPads, buildPtGrid(gbrCuPads, 0.5), alignedTransform.apply, PAD_TOL_MM), transform: alignedTransform }
        : findBestRigidAlignment(pcbPadPts, gbrCuPads, PAD_TOL_MM);

      if (padAlign.unmatchedPcb.length > 0) {
        verifiedGraphicsMatch = false;
        const first = padAlign.unmatchedPcb[0];
        pushFinding('SYNC-PCB-GBR-COPPER-MASK', 'FAIL', 'critical',
          `PCB↔Gerber 铜焊盘图形不一致（${padAlign.unmatchedPcb.length}/${pcbPadPts.length} 个 PCB 焊盘在 Gerber 铜层未匹配）`,
          `按刚体对齐（${padAlign.transform.name}，容差 ±${PAD_TOL_MM}mm）比对，首个缺失焊盘位于 PCB (${first.x.toFixed(2)}mm, ${first.y.toFixed(2)}mm, ${first.layerSide})，疑似 Gerber 铜层过期或版本混用。`,
          '重新从当前 PCB 导出全部铜箔与阻焊层，避免将旧版 Gerber 送厂打板。');
      }

      if (!gbrMaskPads.length && !maskRegions.length && !uncertainMaskSides.size) unknownRules.add('SYNC-PCB-GBR-COPPER-MASK');
      else {
        const maskTol = PAD_TOL_MM + 0.05;
        const maskTolSq = maskTol * maskTol;
        const maskGrid = buildPtGrid(gbrMaskPads, 0.5);
        let missingMaskCount = 0, unresolvedMaskCount = 0;
        for (const p of pcbPadPts) {
          const tp = padAlign.transform.apply(p.x, p.y);
          let hasOpening = false;
          maskGrid.query(tp.x - maskTol, tp.y - maskTol, tp.x + maskTol, tp.y + maskTol, (idx) => {
            const m = gbrMaskPads[idx];
            if (p.layerSide && m.layerSide && p.layerSide !== m.layerSide) return;
            const dx = tp.x - m.x, dy = tp.y - m.y;
            if (dx * dx + dy * dy <= maskTolSq) { hasOpening = true; return true; }
          });
          if (!hasOpening && !maskRegions.some(r => r.side === p.layerSide && pointInRegion(tp.x, tp.y, r.geometry))) {
            if (p.layerSide && uncertainMaskSides.has(p.layerSide)) unresolvedMaskCount++;
            else missingMaskCount++;
          }
        }
        if (unresolvedMaskCount) {
          pushFinding('SYNC-PCB-GBR-COPPER-MASK', 'UNKNOWN', 'medium',
            '部分阻焊开窗无法核实',
            `有 ${unresolvedMaskCount} 个焊盘未匹配到开窗，所在阻焊层的几何解析不完整。`,
            '请在独立 CAM 查看器中核对阻焊层。');
        }
        if (missingMaskCount > 0) {
          verifiedGraphicsMatch = false;
          pushFinding('SYNC-PCB-GBR-COPPER-MASK', 'FAIL', 'high',
            `PCB↔Gerber 阻焊开窗缺失（${missingMaskCount}/${pcbPadPts.length} 个焊盘未在阻焊层开窗）`,
            `有 ${missingMaskCount} 个 PCB 焊盘在对应阻焊层（Soldermask）中找不到开窗图形，可能导致绿油盖焊盘无法焊接。`,
            '检查焊盘阻焊扩张属性并重新导出阻焊层 Gerber。');
        }
      }
    }
  }

  if (verifiedGraphicsMatch && [...unknownRules].some(id => id.startsWith('SYNC-PCB-GBR-'))) verifiedGraphicsMatch = null;
  let gerberExportTrust: CrossStageProvenanceSummary['gerberExportTrust'] = 'not_applicable';
  let provenanceNote = '本次审查未包含 Gerber 外部导出包。';
  if (hasGbr) {
    if (options?.verifiedExportChainPcbHash && options?.expectedPcbHash && options.verifiedExportChainPcbHash === options.expectedPcbHash) {
      gerberExportTrust = 'verified_export_chain';
      provenanceNote = 'Gerber 来自可信导出链且输入 PCB 内容哈希一致（哈希仅证明文件内容一致，不单独替代工艺验证）。';
    } else {
      gerberExportTrust = 'external_unverified_import';
      provenanceNote =
        verifiedGraphicsMatch === true
          ? '已核对 PCB↔Gerber 图形一致（容差内），但该 Gerber 为外部导入且缺少可信导出链记录，未核实导出来源（不以文件名或修改时间证明一致）。'
          : '外部导入 Gerber 缺少可信导出链记录，且存在图形差异或待核实项（不以文件名或修改时间证明一致）。';
    }
  }

  return {
    findings,
    unknownRules,
    naRules,
    provenance: { parserVersion: GERBER_PARSER_VERSION, gerberExportTrust, verifiedGraphicsMatch, provenanceNote: provenanceNote + endpointNote },
  };
}
