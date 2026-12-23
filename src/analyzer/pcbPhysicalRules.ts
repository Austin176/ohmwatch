// SPDX-License-Identifier: AGPL-3.0-only
import type { PcbCopperAreaSummary, PcbPadSummary, PcbTraceSegment, PcbViaRecord, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { BoardPolicy } from '../policy/boardPolicy.ts';
import type { CircuitContext } from './circuitContext.ts';
import { matchDatasheetProfile } from '../datasheet/profileLoader.ts';
import { isCapacitor, isConnectorPlacement, isIcOrActive, isInductorOrBead, isPopulated } from './componentClassifiers.ts';
import { SpatialGrid2D, segmentCoordsDist } from './geometry2d.ts';
import { EXPOSED_PAD_PIN_RE, isGroundNet, isPositivePowerRailNet, parseCapacitanceUf, parsePotentialFromNetName, parseVoltageFromNetName } from './netParsers.ts';
import { onReferenceCopper, supportedWidthMil, incompletePcbGeometry, copperDistanceMil, copperFeatures, referencePlaneGap, type CopperFeature } from './pcbCopperGeometry.ts';
import type { AuditFinding } from './types.ts';

const MIL_PER_MM = 39.3701;
const HIGH_SPEED_NET_RE = /(?:^|_)(?:usb[_-]?d[pm+-]?|d\+|d-|dp\d*|dm\d*|clk|clock|xtal|osc|sck|sclk|qspi|sdio|eth|rmii|rgmii|hdmi|lvds|mipi|swclk|swdio)(?:$|_|\d)/i;
const SWITCHING_NODE_PIN_RE = /^(?:sw|ph|lx|phase|sw\d+)$/i;
const SENSITIVE_NET_RE = /(?:^|_)(?:fb|vfb|feedback|xtal|osc|adc|ain|vref|avref|mic|audio|sense|isense|vsense|avdd|vdda)(?:$|_|\d)/i;
const HIGH_VOLTAGE_HINT_RE = /(?:^|_)(?:ac|mains|hv|high[_-]?volt|line|neutral|live|220v|230v|110v|120v|380v|400v)(?:$|_|\d)/i;
const XTAL_PIN_RE = /^(?:osc|xtal|x(?:in|out)|xi|xo|hse|lse)/i;

const milToMm = (mil: number): number => Number((mil / MIL_PER_MM).toFixed(2));
const segLenMil = (s: PcbTraceSegment): number => Math.hypot(s.x2Mil - s.x1Mil, s.y2Mil - s.y1Mil);
const segmentsMinDistMil = (a: PcbTraceSegment, b: PcbTraceSegment): number =>
  Math.max(0, segmentCoordsDist(a.x1Mil, a.y1Mil, a.x2Mil, a.y2Mil, b.x1Mil, b.y1Mil, b.x2Mil, b.y2Mil) - (a.widthMil + b.widthMil) / 2);

function isAdjacentCopperLayer(l1: number, l2: number, layerCount: number): boolean {
  if (l1 === l2) return true;
  if (layerCount <= 2) return (l1 === 1 && l2 === 2) || (l1 === 2 && l2 === 1);
  if ((l1 === 1 && l2 === 15) || (l2 === 1 && l1 === 15)) return true;
  const lastInner = 15 + Math.max(0, layerCount - 3);
  return (l1 === 2 && l2 === lastInner) || (l2 === 2 && l1 === lastInner) || (l1 >= 15 && l2 >= 15 && Math.abs(l1 - l2) === 1);
}

function buildPointGrid<T>(items: T[], getX: (t: T) => number, getY: (t: T) => number, cellSize: number): SpatialGrid2D {
  const grid = new SpatialGrid2D(cellSize, items.length);
  for (let i = 0; i < items.length; i++) {
    const x = getX(items[i]), y = getY(items[i]);
    grid.insert(i, x, y, x, y);
  }
  return grid;
}

function buildSegmentGrid(segs: PcbTraceSegment[], cellSizeMil: number): { grid: SpatialGrid2D; maxHalfW: number } {
  let sumSpan = 0;
  const sampleN = Math.min(segs.length, 64);
  for (let i = 0; i < sampleN; i++) sumSpan += Math.max(Math.abs(segs[i].x2Mil - segs[i].x1Mil), Math.abs(segs[i].y2Mil - segs[i].y1Mil));
  const grid = new SpatialGrid2D(Math.max(cellSizeMil, sampleN > 0 ? sumSpan / sampleN : cellSizeMil), segs.length);
  let maxHalfW = 0;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i], hw = s.widthMil * 0.5;
    if (hw > maxHalfW) maxHalfW = hw;
    grid.insert(i, Math.min(s.x1Mil, s.x2Mil) - hw, Math.min(s.y1Mil, s.y2Mil) - hw, Math.max(s.x1Mil, s.x2Mil) + hw, Math.max(s.y1Mil, s.y2Mil) + hw);
  }
  return { grid, maxHalfW };
}

function findNearestViaOrPad<T>(
  items: T[], grid: SpatialGrid2D | null, x: number, y: number, threshold: number,
  getX: (t: T) => number, getY: (t: T) => number,
): { within: boolean; bestDist: number; bestItem: T | null } {
  const threshSq = threshold * threshold;
  if (grid) {
    let within = false;
    grid.query(x - threshold, y - threshold, x + threshold, y + threshold, (idx) => {
      const it = items[idx], dx = x - getX(it), dy = y - getY(it);
      if (dx * dx + dy * dy <= threshSq) { within = true; return true; }
    });
    if (within) return { within: true, bestDist: 0, bestItem: null };
    for (let r = threshold * 2; r <= threshold * 16; r *= 2) {
      let bestSq = Infinity, bestItem: T | null = null;
      grid.query(x - r, y - r, x + r, y + r, (idx) => {
        const it = items[idx], sq = (x - getX(it)) ** 2 + (y - getY(it)) ** 2;
        if (sq < bestSq) { bestSq = sq; bestItem = it; }
      });
      if (bestItem !== null && bestSq <= r * r) return { within: false, bestDist: Math.sqrt(bestSq), bestItem };
    }
  }
  let bestSq = Infinity, bestItem: T | null = null;
  for (let i = 0; i < items.length; i++) {
    const it = items[i], sq = (x - getX(it)) ** 2 + (y - getY(it)) ** 2;
    if (sq < bestSq) {
      bestSq = sq; bestItem = it;
      if (sq <= threshSq) return { within: true, bestDist: Math.sqrt(sq), bestItem };
    }
  }
  return { within: false, bestDist: Number.isFinite(bestSq) ? Math.sqrt(bestSq) : Infinity, bestItem };
}

function groupInto<K, V>(map: Map<K, V[]>, key: K, item: V): void {
  const list = map.get(key);
  if (list) list.push(item);
  else map.set(key, [item]);
}

function checkConnectorSide(snapshot: ProjectSnapshot, findings: AuditFinding[], evaluated?: Set<string>, uncertain?: Set<string>): void {
  const ruleId = 'PCB-BOTTOM-CONNECTOR';
  const placements = snapshot.pcbComponents ?? [];
  const parts = new Map(snapshot.components.map(c => [c.designator, c]));
  const mounted = placements.filter(c => {
    const part = parts.get(c.designator);
    return !part || isPopulated(part);
  });
  const connectors = mounted.filter(c => isConnectorPlacement(c.designator, c.footprint ?? '', parts.get(c.designator)));
  const top = connectors.filter(c => c.layer === 1).length;
  const bottom = connectors.filter(c => c.layer === 2);
  const unknown = connectors.length - top - bottom.length;
  const topParts = mounted.filter(c => c.layer === 1).length;
  if (unknown || snapshot.pcbDrcApiFailures?.some(s => s.includes('pcb_PrimitiveComponent')) ||
      (!placements.length && snapshot.pcbDrcState !== 'empty') ||
      (!topParts && mounted.some(c => c.layer !== 2))) uncertain?.add(ruleId);
  // Through-hole pads span both copper faces. Only the body determines the mating side.
  if (!topParts || !connectors.length) return;
  evaluated?.add(ruleId);
  for (const c of bottom) {
    const part = parts.get(c.designator);
    const label = [c.designator, c.footprint || part?.footprint, part?.partNumber || part?.displayName].filter(Boolean).join(' ');
    findings.push({
      ruleId, category: 'dfm', severity: 'medium', authority: 'L2', conclusion: 'RISK',
      factSources: ['eda_direct'], autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
      title: `底层接插件需确认装配面：${c.designator} (BottomLayer)`,
      designators: [c.designator], nets: [],
      evidence: `${label} 位于底层 BottomLayer (2)。已识别 ${connectors.length} 个接插件，顶层 ${top} 个，底层 ${bottom.length} 个，面未知 ${unknown} 个。全板有 ${topParts} 个顶层器件。`,
      suggestion: '核对插接方向、1 脚线序和机壳开孔，防止镜像反接或结构干涉。若误翻面，请移回顶层并复核布线；若有意底装，请确认双面过炉或手工补焊的成本与良率。',
      manualCheckStep: '将 PCB 装配图与接口图纸、线束及外壳逐项对照，直插件以本体所在面为准。',
      structuredEvidence: {
        target: label, actualValue: `BottomLayer (2). Connectors: ${connectors.length} total, ${top} top, ${bottom.length} bottom, ${unknown} unknown`,
        allowedValue: 'Mounting side specified by the assembly drawing',
        basis: 'PCB component placement, independent of pad layers',
        applicability: 'Connectors on boards with top-side components',
        impact: 'Mirrored pin order, enclosure interference, extra reflow or hand soldering costs and yield loss',
        remediation: 'Check pin 1, mating direction and enclosure cutout. Move to TopLayer and recheck routing if flipped unintentionally.',
      },
    });
  }
}

export function runPcbPhysicalRules(
  snapshot: ProjectSnapshot,
  findings: AuditFinding[],
  options?: { policy?: BoardPolicy; circuitContext?: CircuitContext; evaluated?: Set<string>; uncertain?: Set<string> },
): void {
  checkConnectorSide(snapshot, findings, options?.evaluated, options?.uncertain);
  const partial = incompletePcbGeometry(snapshot);
  const segments = snapshot.pcbTraceSegments ?? [];
  const vias = snapshot.pcbVias ?? [];
  const pads = snapshot.pcbPads ?? [];
  const copperAreas = snapshot.pcbCopperAreas ?? [];
  const layerCount = options?.policy?.operatingConditions?.pcbLayers ?? snapshot.pcbStackup?.enabledCopperLayerCount ?? snapshot.pcbStackup?.layerCount ?? snapshot.pcbRouting?.copperLayerCount ?? 2;
  const copperOz = options?.policy?.operatingConditions?.pcbCopperOz ?? snapshot.pcbStackup?.copperWeightOz ?? 1;

  const voltageCache = new Map<string, number | null>();
  const resolveVoltage = (net: string): number | null => {
    let v = voltageCache.get(net);
    if (v === undefined) {
      v = options?.circuitContext ? options.circuitContext.resolveNetVoltage(net) : parseVoltageFromNetName(net);
      voltageCache.set(net, v);
    }
    return v;
  };
  const powerNetCache = new Map<string, boolean>();
  const isPowerNet = (net: string): boolean => {
    let p = powerNetCache.get(net);
    if (p === undefined) {
      p = isPositivePowerRailNet(net) || ((resolveVoltage(net) ?? 0) > 0);
      powerNetCache.set(net, p);
    }
    return p;
  };

  const segsByNet = new Map<string, PcbTraceSegment[]>();
  for (const s of segments) if (s.net && (isPowerNet(s.net) || HIGH_SPEED_NET_RE.test(s.net))) groupInto(segsByNet, s.net, s);
  const viasByNet = new Map<string, PcbViaRecord[]>();
  for (const v of vias) if (v.net && (isPowerNet(v.net) || HIGH_SPEED_NET_RE.test(v.net))) groupInto(viasByNet, v.net, v);
  const padsByDes = new Map<string, PcbPadSummary[]>();
  for (const p of pads) if (p.designator) groupInto(padsByDes, p.designator, p);

  // 1. PCB-FOOTPRINT-PIN-MISMATCH
  const uncertainDesSet = new Set((snapshot.uncertainDesignators ?? []).map((d) => d.trim().toUpperCase()));
  if (!partial.pads && pads.length > 0 && snapshot.netlistSource !== 'canvas_fallback') {
    for (const comp of snapshot.components) {
      if (snapshot.netlistSource !== 'jlceda_netlist_v2' && uncertainDesSet.has(comp.designator.trim().toUpperCase())) continue;
      const compPads = padsByDes.get(comp.designator);
      if (!compPads?.length) continue;
      if (comp.pins.some((p) => p.net && p.number)) options?.evaluated?.add('PCB-FOOTPRINT-PIN-MISMATCH');
      const padPinNums = new Set(compPads.map((p) => (p.pinNumber ?? '').trim().toUpperCase()));
      const missingPins = comp.pins.filter((p) => Boolean(p.net) && (p.number ?? '').trim() && !padPinNums.has((p.number ?? '').trim().toUpperCase()));
      if (missingPins.length > 0) {
        findings.push({
          ruleId: 'PCB-FOOTPRINT-PIN-MISMATCH', category: 'dfm', severity: 'critical', authority: 'L0', conclusion: 'FAIL',
          factSources: ['eda_direct'], autoFixable: false, reviewStatus: 'CONFIRMED',
          title: `PCB 封装焊盘缺失原理图已连线引脚：${comp.designator}（缺 ${missingPins.map((p) => `#${p.number}`).join(', ')}）`,
          designators: [comp.designator], componentIds: comp.uniqueId ? [comp.uniqueId] : undefined,
          nets: Array.from(new Set(missingPins.map((p) => p.net))),
          evidence: `器件 ${comp.designator}(${comp.partNumber}${comp.footprint ? ` / ${comp.footprint}` : ''}) 在原理图中有已连接引脚 ${missingPins.map((p) => `${p.name}(#${p.number}→${p.net})`).join('、')}，但 PCB 封装焊盘集合仅包含 [${Array.from(padPinNums).slice(0, 12).join(', ')}]，将导致贴装开路或网表映射错误。`,
          suggestion: '请核对原理图符号引脚编号与 PCB 封装焊盘编号是否一致（含 EP/散热焊盘编号），修正封装映射后重新同步 PCB。',
          structuredEvidence: {
            target: `${comp.designator} (${comp.footprint || comp.partNumber})`,
            actualValue: `Missing PCB pads for connected pins: ${missingPins.map((p) => `#${p.number}(${p.name})`).join(', ')}`,
            allowedValue: 'Every connected schematic pin number must match a physical PCB pad',
            basis: 'Schematic-to-PCB footprint pin mapping consistency',
            applicability: 'Components present in both schematic netlist and PCB pads',
            impact: 'Open circuit or wrong pin connection on fabricated PCB',
            remediation: `Update footprint pin numbering for ${comp.designator} and re-import changes to PCB`,
          },
        });
      }
    }
  }

  // Walk only the unbranched sense stub. Stop before any possible load,
  // via, pour or junction, including contacts in the middle of a trace.
  function feedbackStubs(net: string, tracks: PcbTraceSegment[]) {
    const result = new Set<PcbTraceSegment>();
    if (partial.pads || partial.vias || snapshot.netlistSource === 'canvas_fallback' ||
        segments.length !== snapshot.pcbRouting?.totalTraceSegments || !snapshot.pcbCopperAreas ||
        snapshot.pcbDrcApiFailures?.some(f => /^pcb_Primitive(?:Pour|Line)\./.test(f))) return result;
    for (const c of snapshot.components) {
      const fb = c.pins.find(p => p.net === net && /^FB$/i.test(p.name));
      if (!fb || fb.number !== '3' || !isPopulated(c) || matchDatasheetProfile(c)?.profileId !== 'TPS62825-FIXED') continue;
      const sw = c.pins.find(p => /^SW$/i.test(p.name))?.net;
      if (!sw || sw === net || !snapshot.components.some(l => isInductorOrBead(l) && isPopulated(l) &&
          l.pins.some(p => p.net === sw) && l.pins.some(p => p.net === net))) continue;
      const pad = padsByDes.get(c.designator)?.find(p => p.net === net && p.pinNumber === fb.number);
      if (!pad || pad.estimatedSize || !pad.id || pad.layer === 12) continue;
      const layer = pad.layer;
      const features = [...copperFeatures(tracks, pads.filter(p => p.net === net), viasByNet.get(net) ?? [], layerCount)]
        .filter(f => f.layer === layer);
      const start = features.find(f => f.kind === 'pad' && f.id === pad.id);
      if (!start || features.some(f => f.incomplete)) continue;
      const pours = copperAreas.filter(a => a.layer === layer && a.net === net);
      let prev: CopperFeature | undefined, cur: CopperFeature = start;
      while (!result.has(cur)) {
        if (pours.some(({ bboxMil: b }) => !b || !(Math.max(cur.x1Mil, cur.x2Mil) + cur.widthMil / 2 < b.minX ||
            Math.min(cur.x1Mil, cur.x2Mil) - cur.widthMil / 2 > b.maxX ||
            Math.max(cur.y1Mil, cur.y2Mil) + cur.widthMil / 2 < b.minY ||
            Math.min(cur.y1Mil, cur.y2Mil) - cur.widthMil / 2 > b.maxY))) break;
        const next = features.filter(f => f !== cur && f !== prev && copperDistanceMil(cur, f) <= 0.1);
        if (next.length !== 1) break;
        if (cur !== start) result.add(cur);
        if (next[0].kind) break;
        prev = cur;
        cur = next[0];
      }
    }
    return result;
  }

  // 2. PCB-POWER-BOTTLENECK
  if (segments.length > 0) {
    const componentLoads = options?.policy?.operatingConditions?.componentLoads ?? {};
    const railLoadA = new Map<string, number>();
    for (const comp of snapshot.components) {
      const load = componentLoads[comp.designator];
      if (!load || !Number.isFinite(load.currentA) || load.currentA <= 0) continue;
      const nets = new Set(comp.pins.map(p => p.net).filter(n => n && isPowerNet(n)));
      for (const net of nets) railLoadA.set(net, (railLoadA.get(net) ?? 0) + load.currentA);
    }
    for (const [net, netSegs] of segsByNet.entries()) {
      if (!isPowerNet(net)) continue;
      options?.evaluated?.add('PCB-POWER-BOTTLENECK');
      const netLayers = new Set<number>();
      let stubs: Set<PcbTraceSegment> | undefined;
      let maxW = 0;
      let minNarrowSeg: PcbTraceSegment | null = null;
      for (const s of netSegs) {
        netLayers.add(s.layer);
        if (s.widthMil > maxW) maxW = s.widthMil;
        if (s.widthMil < 8 && segLenMil(s) >= 78 && (!minNarrowSeg || s.widthMil < minNarrowSeg.widthMil) &&
            !(stubs ??= feedbackStubs(net, netSegs)).has(s)) minNarrowSeg = s;
      }
      const netVias = viasByNet.get(net) ?? [];
      const declaredI = railLoadA.get(net) ?? 0;

      if (!partial.vias && netLayers.size >= 2 && netVias.length === 1) {
        const v = netVias[0];
        const drillMm = milToMm(v.holeDiameterMil);
        const approxViaCapA = Number((Math.max(0.3, drillMm * 2.5) * Math.sqrt(copperOz)).toFixed(2));
        const loc = `(${milToMm(v.xMil)}mm, ${milToMm(v.yMil)}mm)`;
        if (declaredI > 0 && declaredI > approxViaCapA * 1.2) {
          findings.push({
            ruleId: 'PCB-POWER-BOTTLENECK', category: 'electrical', severity: 'high', authority: 'L1', conclusion: 'FAIL',
            factSources: ['eda_direct', 'user_operating_condition', 'deterministic_formula'], autoFixable: false, reviewStatus: 'CONFIRMED',
            title: `电源轨换层过孔载流瓶颈：${net}（单颗 ${drillMm}mm 过孔承载 ${declaredI.toFixed(2)}A）`,
            designators: [], nets: [net],
            evidence: `电源网络 ${net} 跨 ${netLayers.size} 个铜层，但仅检测到 1 颗换层过孔（坐标 ${loc}，孔径 ${drillMm}mm，${copperOz}oz 铜厚近似安全载流 ~${approxViaCapA}A），低于工况声明负载电流 ${declaredI.toFixed(2)}A（静态几何载流估算，非热仿真）。`,
            suggestion: `请在 ${net} 换层处并联至少 ${Math.ceil(declaredI / approxViaCapA)} 颗过孔或增大过孔孔径以降低压降与局部温升。`,
            structuredEvidence: {
              target: `Via ${v.id || `(${milToMm(v.xMil)}mm,${milToMm(v.yMil)}mm)`} on ${net}`,
              actualValue: `1 via (drill ${drillMm}mm) carrying ${declaredI.toFixed(2)}A`,
              allowedValue: `<= ~${approxViaCapA}A per ${drillMm}mm via (${copperOz}oz copper, ΔT=10°C estimate)`,
              basis: 'IPC-2152/IPC-2221 copper barrel ampacity estimate + user componentLoads',
              applicability: 'Multi-layer power rail with declared load current',
              impact: 'Excessive via voltage drop and localized heating',
              remediation: `Add >= ${Math.ceil(declaredI / approxViaCapA)} parallel stitching vias on ${net}`,
            },
          });
        } else if (declaredI === 0 && drillMm <= 0.25) {
          findings.push({
            ruleId: 'PCB-POWER-BOTTLENECK', category: 'electrical', severity: 'medium', authority: 'L2', conclusion: 'RISK',
            factSources: ['eda_direct', 'conditional_inference'], autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
            title: `电源轨仅靠单颗小过孔换层：${net}（孔径 ${drillMm}mm，负载电流未知）`,
            designators: [], nets: [net],
            evidence: `电源网络 ${net} 跨 ${netLayers.size} 个铜层但仅通过 1 颗 ${drillMm}mm 过孔连接（坐标 ${loc}）；当前缺少该轨负载电流（componentLoads）无法计算精确温升，若主干电流 >0.5A 将形成明显瓶颈。`,
            suggestion: `请补充 ${net} 负载电流或在换层处并联 2–4 颗过孔以提升冗余与载流能力。`,
            structuredEvidence: {
              target: `Via ${v.id || `(${milToMm(v.xMil)}mm,${milToMm(v.yMil)}mm)`} on ${net}`,
              actualValue: `1 via (drill ${drillMm}mm), load current unknown`,
              allowedValue: 'Multiple parallel vias recommended for main power transitions (>0.5A)',
              basis: 'Geometric via bottleneck check (load current not provided; not a thermal simulation)',
              applicability: 'Multi-layer power rail transitioning through a single <=0.25mm via',
              impact: 'Single-point reliability and current-carrying bottleneck',
              remediation: `Add parallel vias on ${net} or declare exact branch load current in board policy`,
            },
          });
        }
      }
      if (maxW >= 20 && minNarrowSeg && minNarrowSeg.widthMil < maxW * 0.35) {
        const nLenMm = milToMm(segLenMil(minNarrowSeg));
        const supported = supportedWidthMil(minNarrowSeg, copperAreas);
        const support = supported > minNarrowSeg.widthMil
          ? `同层同网铺铜可覆盖至少 ${supported.toFixed(1)} mil 的连续铜带，需按实际分流复核。`
          : '未证实该段有连续的同层同网铺铜分流，需核对实际负载。';
        findings.push({
          ruleId: 'PCB-POWER-BOTTLENECK', category: 'electrical', severity: 'medium', authority: 'L2', conclusion: 'RISK',
          factSources: ['eda_direct', 'conditional_inference'], autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
          title: `电源网络存在疑似缩颈：${net}（${maxW.toFixed(1)}mil → ${minNarrowSeg.widthMil.toFixed(1)}mil）`,
          designators: [], nets: [net],
          evidence: `电源网络 ${net} 同网最宽走线为 ${maxW.toFixed(1)} mil，但在第 ${minNarrowSeg.layer} 层 (${milToMm(minNarrowSeg.x1Mil)}mm, ${milToMm(minNarrowSeg.y1Mil)}mm)→(${milToMm(minNarrowSeg.x2Mil)}mm, ${milToMm(minNarrowSeg.y2Mil)}mm) 处线宽为 ${minNarrowSeg.widthMil.toFixed(1)} mil（长 ${nLenMm} mm），${support}（同网宽度比较，尚未确认主干是否缩窄）`,
          suggestion: `请检查缩颈段是否位于大电流主干路径上，如是请加宽至 ≥${Math.max(12, Math.round(maxW * 0.6))} mil 或改用铺铜过渡。`,
          structuredEvidence: {
            target: `Trace ${minNarrowSeg.id || net} on layer ${minNarrowSeg.layer}`,
            actualValue: `${minNarrowSeg.widthMil.toFixed(1)} mil neck-down (${nLenMm} mm) vs ${maxW.toFixed(1)} mil trunk`,
            allowedValue: '>= 35% of trunk width or >= 8 mil on main power path',
            basis: 'Geometric trace neck-down analysis (not a thermal simulation)',
            applicability: 'Power rail with >=20 mil trunk and >=2 mm segment <8 mil',
            impact: 'Localized IR drop and current-density bottleneck',
            remediation: `Widen the necked-down segment on ${net} or route via copper pour`,
          },
        });
      }
    }
  }

  // 3. PCB-DECOUPLING-LOOP-DISTANCE (SpatialGrid2D + worst-pad per rail so pad order never masks un-decoupled pins)
  if (!partial.pads && pads.length > 0 && snapshot.netlistSource !== 'canvas_fallback') {
    type DecapEntry = { capDes: string; railPad: PcbPadSummary };
    const railKey = (rail: string, ground: string) => JSON.stringify([rail, ground]);
    const decapPadsByRail = new Map<string, DecapEntry[]>();
    for (const c of snapshot.components) {
      if (!isCapacitor(c) || !isPopulated(c)) continue;
      const capUf = parseCapacitanceUf(c);
      if (capUf !== null && capUf > 2.2) continue;
      const cPads = padsByDes.get(c.designator);
      if (!cPads || cPads.length < 2) continue;
      const gndPad = cPads.find((p) => p.net && isGroundNet(p.net));
      const railPad = cPads.find((p) => p.net && isPowerNet(p.net));
      if (gndPad && railPad) {
        const entry = { capDes: c.designator, railPad };
        groupInto(decapPadsByRail, railKey(railPad.net, gndPad.net), entry);
        groupInto(decapPadsByRail, railKey(railPad.net, ''), entry); // Preserve the original distance check for ambiguous domains.
      }
    }
    const decapThresholdMil = 10 * MIL_PER_MM;
    const decapGrids = new Map<string, SpatialGrid2D>();
    for (const [rail, list] of decapPadsByRail.entries()) {
      if (list.length > 8) decapGrids.set(rail, buildPointGrid(list, (d) => d.railPad.xMil, (d) => d.railPad.yMil, decapThresholdMil));
    }
    for (const ic of snapshot.components) {
      if (!isIcOrActive(ic) || !isPopulated(ic)) continue;
      const icPads = padsByDes.get(ic.designator);
      if (!icPads?.length) continue;
      const grounds = new Set(icPads.map((pad) => pad.net).filter((net) => net && isGroundNet(net)));
      const ground = grounds.size === 1 ? [...grounds][0] : '';
      const worstByRail = new Map<string, { pad: PcbPadSummary; distMil: number; cap: DecapEntry }>();
      for (const p of icPads) {
        if (!p.net || !isPowerNet(p.net)) continue;
        const key = railKey(p.net, ground);
        const railDecaps = decapPadsByRail.get(key);
        if (!railDecaps?.length) continue;
        options?.evaluated?.add('PCB-DECOUPLING-LOOP-DISTANCE');
        const nearest = findNearestViaOrPad(railDecaps, decapGrids.get(key) ?? null, p.xMil, p.yMil, decapThresholdMil, (d) => d.railPad.xMil, (d) => d.railPad.yMil);
        if (nearest.within || !nearest.bestItem || nearest.bestDist <= decapThresholdMil) continue;
        const prev = worstByRail.get(p.net);
        if (!prev || nearest.bestDist > prev.distMil) worstByRail.set(p.net, { pad: p, distMil: nearest.bestDist, cap: nearest.bestItem });
      }
      for (const [net, { pad: p, distMil, cap: bestCap }] of worstByRail.entries()) {
        const distMm = milToMm(distMil);
        const sameLayer = p.layer === bestCap.railPad.layer;
        findings.push({
          ruleId: 'PCB-DECOUPLING-LOOP-DISTANCE', category: 'electrical', severity: distMm >= 20 ? 'high' : 'medium',
          authority: 'L2', conclusion: 'RISK', factSources: ['eda_direct', 'deterministic_formula'], autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
          title: `去耦电容距芯片电源引脚过远：${ic.designator}(${net}) 最近电容 ${bestCap.capDes} 达 ${distMm} mm`,
          designators: [ic.designator, bestCap.capDes], componentIds: ic.uniqueId ? [ic.uniqueId] : undefined, nets: [net],
          evidence: `芯片 ${ic.designator} 电源焊盘 #${p.pinNumber}（第 ${p.layer} 层，坐标 (${milToMm(p.xMil)}mm, ${milToMm(p.yMil)}mm)）到同轨最近去耦电容 ${bestCap.capDes}（第 ${bestCap.railPad.layer} 层，坐标 (${milToMm(bestCap.railPad.xMil)}mm, ${milToMm(bestCap.railPad.yMil)}mm)）的直线物理距离为 ${distMm} mm${sameLayer ? '' : '（且位于异面）'}，超过建议的 10 mm 物理就近上限，高频去耦回路寄生电感偏大。`,
          suggestion: `请将去耦电容 ${bestCap.capDes} 移至距 ${ic.designator} 电源引脚 3–5 mm 内，并为其 GND 焊盘就近打地过孔以缩短回流环路。`,
          assumptions: '10 mm 为经验性物理距离上限（常规推荐 3–5 mm），实际可接受距离取决于芯片 di/dt 与原厂 Layout Guidelines；大容值储能电容 (>2.2µF) 已排除。',
          manualCheckStep: `在 PCB 编辑器中测量 ${ic.designator} 第 #${p.pinNumber} 焊盘到 ${bestCap.capDes} 电源端焊盘的走线与回流过孔总环路长度，并核对是否遵循「过孔 → 电容 → 芯片引脚」顺序。`,
          structuredEvidence: {
            target: `${ic.designator}.#${p.pinNumber} (${net}) <-> ${bestCap.capDes}`,
            actualValue: `${distMm} mm (${sameLayer ? `same layer L${p.layer}` : `opposite layers L${p.layer}/L${bestCap.railPad.layer}`})`,
            allowedValue: '<= 10 mm (3–5 mm recommended for high-frequency decoupling)',
            basis: 'Euclidean pad-to-pad physical distance in board coordinates (rotation/mirror invariant)',
            applicability: 'Active ICs with resolved PCB power pad and local decoupling capacitors on the same rail',
            impact: 'Elevated decoupling loop inductance weakens transient noise suppression',
            remediation: `Place ${bestCap.capDes} within 3–5 mm of ${ic.designator} pin #${p.pinNumber} with direct short GND via`,
          },
        });
      }
    }
  }

  // 4. PCB-HIGH-SPEED-RETURN-PATH
  const gndVias = vias.filter((v) => v.net && isGroundNet(v.net));
  const viaRadiusMil = 3.0 * MIL_PER_MM;
  const referenceLayers = new Map<PcbViaRecord, Set<number>>();
  function spans(v: PcbViaRecord, layers: number[]) {
    let connected = referenceLayers.get(v);
    if (!connected) {
      connected = new Set(gndPours.filter(a => onReferenceCopper(v, a)).map(a => a.layer));
      referenceLayers.set(v, connected);
    }
    return layers.every(l => [...connected].some(ref => ref !== l && isAdjacentCopperLayer(ref, l, layerCount)));
  }
  const gndPours = copperAreas.filter((a) => a.net && isGroundNet(a.net));
  const adjPoursByLayer = new Map<number, PcbCopperAreaSummary[]>();
  const layerLabel = (id: number) => 'L' + (id === 2 ? layerCount : id >= 15 ? id - 13 : id);

  for (const [net, netSegs] of segsByNet.entries()) {
    if (!HIGH_SPEED_NET_RE.test(net) || (isPowerNet(net) && /^MIPI_\d+V\d+$/i.test(net))) continue;
    const netLayers = new Set(netSegs.map((s) => s.layer));
    function transitionLayers(sv: PcbViaRecord) {
      const layers = new Set(netSegs.filter(t => !t.estimatedSize && Math.min(
        Math.hypot(t.x1Mil - sv.xMil, t.y1Mil - sv.yMil), Math.hypot(t.x2Mil - sv.xMil, t.y2Mil - sv.yMil)
      ) <= sv.diameterMil / 2).map(t => t.layer));
      // A via in a pad can change layers without a fanout trace on that side.
      if (!partial.pads) for (const p of pads) {
        if (p.net === net && (p.layer === 1 || p.layer === 2) &&
            !p.estimatedSize && Math.hypot(p.xMil - sv.xMil, p.yMil - sv.yMil) + sv.holeDiameterMil / 2 <=
              Math.min(p.padWidthMil ?? 0, p.padHeightMil ?? 0) / 2) layers.add(p.layer);
      }
      return [...layers].filter(l => !sv.layers || sv.layers.includes(l));
    }
    if (!partial.vias && netLayers.size >= 2 && vias.length > 0) {
      for (const sv of viasByNet.get(net) ?? []) {
        options?.evaluated?.add('PCB-HIGH-SPEED-RETURN-PATH');
        const transition = transitionLayers(sv);
        const measured = transition.length >= 2 && transition.every(l => gndPours.some(a =>
          !a.outlineOnly && a.contoursMil?.length && a.layer !== l && isAdjacentCopperLayer(l, a.layer, layerCount)));
        if (!measured) options?.uncertain?.add('PCB-HIGH-SPEED-RETURN-PATH');
        const candidates = measured ? gndVias.filter(v => spans(v, transition)) : gndVias;
        const nearest = findNearestViaOrPad(candidates, null, sv.xMil, sv.yMil, viaRadiusMil, (v) => v.xMil, (v) => v.yMil);
        if (!nearest.within && nearest.bestDist > viaRadiusMil) {
          const distDesc = Number.isFinite(nearest.bestDist) ? `${milToMm(nearest.bestDist)} mm` : '未找到覆盖所需参考层的地过孔';
          findings.push({
            ruleId: 'PCB-HIGH-SPEED-RETURN-PATH', category: 'electrical', severity: 'medium', authority: 'L2', conclusion: 'RISK',
            factSources: ['eda_direct', 'deterministic_formula'], autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
            title: `高速信号换层缺少就近回流地过孔：${net}（最近 GND 过孔 ${distDesc}）`,
            designators: [], nets: [net],
            evidence: `高速/时钟网络 ${net} 在 (${milToMm(sv.xMil)}mm, ${milToMm(sv.yMil)}mm) 处通过信号过孔换层，但半径 3.0 mm 内未检测到参考地回流过孔（最近 GND 过孔距离：${distDesc}）。高频回流路径被迫绕行将增大环路面积与辐射风险（几何回流检查，非 SI/EMC 仿真）。`,
            suggestion: `请在 ${net} 换层过孔旁 1–2 mm 范围内添加 1–2 颗 GND 回流过孔。`,
            assumptions: '3.0 mm 为基于几何距离的回流过孔启发式检查（非电磁仿真）；若信号实际边沿速率较慢（低速 GPIO/低频时钟）则风险较低。',
            manualCheckStep: `定位 PCB 坐标 (${milToMm(sv.xMil)}mm, ${milToMm(sv.yMil)}mm) 处的 ${net} 换层过孔，检查其周围 2 mm 内是否存在同参考域 GND 缝合过孔。`,
            structuredEvidence: {
              target: `Signal via ${sv.id || `(${milToMm(sv.xMil)}mm,${milToMm(sv.yMil)}mm)`} on ${net}`,
              actualValue: `Nearest GND stitching via: ${distDesc}`, allowedValue: '<= 3.0 mm from signal layer-transition via',
              basis: 'High-speed return-current via stitching geometry (not an EM/SI simulation)',
              applicability: 'High-speed / clock / differential nets transitioning between copper layers',
              impact: 'Return-current discontinuity increases impedance mismatch and EMI loop area',
              remediation: `Add a GND stitching via within 1–2 mm of (${milToMm(sv.xMil)}mm, ${milToMm(sv.yMil)}mm)`,
            },
          });
          break;
        }
      }
    }
    let planeRisk: AuditFinding | undefined;
    for (const seg of netSegs) {
      const segLen = segLenMil(seg);
      if (segLen < 4 * MIL_PER_MM) continue;
      let adjPours = adjPoursByLayer.get(seg.layer);
      if (!adjPours) {
        adjPours = gndPours.filter((p) => p.layer !== seg.layer && isAdjacentCopperLayer(seg.layer, p.layer, layerCount));
        adjPoursByLayer.set(seg.layer, adjPours);
      }
      const uncovered = referencePlaneGap(seg, adjPours, viasByNet.get(net));
      if (uncovered === 'unknown') {
        options?.uncertain?.add('PCB-HIGH-SPEED-RETURN-PATH');
        continue;
      }
      options?.evaluated?.add('PCB-HIGH-SPEED-RETURN-PATH');
      if (!uncovered) continue;
      const { antipad } = uncovered;
      const layer = layerLabel(seg.layer);
      const gap = milToMm(uncovered.lengthMil);
      const point = `(${milToMm(uncovered.xMil)} mm, ${milToMm(uncovered.yMil)} mm)`;
      let nearest = Infinity;
      if (antipad) {
        for (const v of gndVias) {
          if (v.net !== antipad.net || !adjPours.some(a => a.layer === antipad.layer && onReferenceCopper(v, a))) continue;
          nearest = Math.min(nearest, Math.hypot(v.xMil - antipad.via.xMil, v.yMil - antipad.via.yMil));
        }
      }
      const local = antipad && nearest <= viaRadiusMil;
      if (local && !partial.vias && !seg.estimatedSize && segments.length === snapshot.pcbRouting?.totalTraceSegments) {
        const sv = antipad.via;
        const layers = transitionLayers(sv);
        // Require the same stitch on both planes, with uninterrupted copper
        // from each isolated antipad rim to the stitch. Distance alone is insufficient.
        if (layers.includes(seg.layer) && layers.length >= 2 && gndVias.some(v => {
          if (v.net !== antipad.net || Math.hypot(v.xMil - sv.xMil, v.yMil - sv.yMil) > viaRadiusMil) return false;
          return layers.every(layer => gndPours.some(area => {
            if (area.layer === layer || !isAdjacentCopperLayer(layer, area.layer, layerCount) ||
                (layer === seg.layer && area.layer !== antipad.layer) || !onReferenceCopper(v, area)) return false;
            const radial = referencePlaneGap({ ...seg, layer, x1Mil: sv.xMil, y1Mil: sv.yMil,
              x2Mil: v.xMil, y2Mil: v.yMil }, [area], [sv]);
            return radial && radial !== 'unknown' && radial.antipad?.via === sv;
          }));
        })) continue;
      }
      const distance = Number.isFinite(nearest) ? `${milToMm(nearest)} mm` : '未确认';
      planeRisk = {
        ruleId: 'PCB-HIGH-SPEED-RETURN-PATH', category: 'electrical', severity: local ? 'medium' : 'high', authority: 'L2', conclusion: 'RISK',
        factSources: ['eda_direct', 'deterministic_formula'], autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
        title: antipad ? `高速信号过孔避空处需核对回流：${net}（${layer}）` : `高速信号疑似跨越参考地平面分割缝：${net}（${layer}）`,
        designators: [], nets: [net],
        evidence: antipad
          ? `${net} 在 ${layer} 的走线端部与 ${layerLabel(antipad.layer)} 上同信号过孔的圆形避空重合，缺口投影长 ${gap} mm，中心 ${point}。最近的 ${antipad.net} 过孔中心距为 ${distance}。此段其余部分有同层同网参考铜覆盖，仍需核实回流连接。`
          : `高速网络 ${net} 在 ${layer} 的走线段 (${milToMm(seg.x1Mil)}mm, ${milToMm(seg.y1Mil)}mm)→(${milToMm(seg.x2Mil)}mm, ${milToMm(seg.y2Mil)}mm) 有一段长 ${gap} mm 的投影未被相邻层已知地铜覆盖，中心 ${point}，疑似跨分割走线（静态几何检查，非 SI/EMC 仿真）。`,
        suggestion: antipad ? '核对信号换层前后的参考层和地过孔连接，确认回流可就近换层。请保留信号过孔的电气避空。'
          : `请调整 ${net} 走线，使其全程位于连续的 GND 参考平面上方。`,
        structuredEvidence: {
          target: `Trace ${seg.id || net} on ${layer} (EDA layer ID ${seg.layer})`,
          actualValue: `${gap} mm uncovered at ${point}` + (antipad ? `, local via antipad on ${layerLabel(antipad.layer)}, nearest ${antipad.net} via: ${distance}` : ''),
          allowedValue: 'Continuous adjacent reference plane and a nearby return path at transitions',
          basis: 'Adjacent-layer GND fill and 3 mm stitching-via heuristic (not an SI/EMC simulation)',
          applicability: 'High-speed / clock / differential traces >= 4 mm with adjacent GND pour geometry',
          impact: 'An interrupted return path can increase impedance discontinuities and EMI',
          remediation: antipad ? 'Verify reference-layer stitching at the transition' : `Reroute ${net} over a continuous reference plane`,
        },
      };
      if (!local) break; // A later split on the same net takes priority over a local antipad.
    }
    if (planeRisk) findings.push(planeRisk);
  }

  // 5. PCB-SWITCHING-NOISE-PROXIMITY
  if (segments.length > 0) {
    const swNets = new Set<string>();
    for (const ic of snapshot.components) {
      if (isIcOrActive(ic)) for (const p of ic.pins) if (p.net && SWITCHING_NODE_PIN_RE.test((p.name ?? '').trim())) swNets.add(p.net.trim());
    }
    if (swNets.size > 0) {
      const swSegs: PcbTraceSegment[] = [], sensSegs: PcbTraceSegment[] = [];
      for (const s of segments) {
        if (swNets.has(s.net)) swSegs.push(s);
        else if (SENSITIVE_NET_RE.test(s.net)) sensSegs.push(s);
      }
      if (swSegs.length > 0 && sensSegs.length > 0) {
        const swThresholdMil = 1.0 * MIL_PER_MM;
        const sensNetCount = new Set(sensSegs.map((s) => s.net)).size;
        const { grid: sensGrid, maxHalfW } = buildSegmentGrid(sensSegs, Math.max(swThresholdMil, 60));
        const reportedSwPairs = new Set<string>();
        const reportedBySwNet = new Map<string, number>();
        for (const sw of swSegs) {
          if ((reportedBySwNet.get(sw.net) ?? 0) >= sensNetCount) continue;
          const pad = swThresholdMil + sw.widthMil * 0.5 + maxHalfW;
          sensGrid.query(
            Math.min(sw.x1Mil, sw.x2Mil) - pad, Math.min(sw.y1Mil, sw.y2Mil) - pad,
            Math.max(sw.x1Mil, sw.x2Mil) + pad, Math.max(sw.y1Mil, sw.y2Mil) + pad,
            (idx) => {
              const sens = sensSegs[idx], pairKey = `${sw.net}|${sens.net}`;
              if (!isAdjacentCopperLayer(sw.layer, sens.layer, layerCount) || reportedSwPairs.has(pairKey)) return;
              options?.evaluated?.add('PCB-SWITCHING-NOISE-PROXIMITY');
              const distMil = segmentsMinDistMil(sw, sens);
              if (distMil < swThresholdMil) {
                reportedSwPairs.add(pairKey);
                const nextCnt = (reportedBySwNet.get(sw.net) ?? 0) + 1;
                reportedBySwNet.set(sw.net, nextCnt);
                const distMm = milToMm(distMil);
                findings.push({
                  ruleId: 'PCB-SWITCHING-NOISE-PROXIMITY', category: 'electrical', severity: 'high', authority: 'L2', conclusion: 'RISK',
                  factSources: ['eda_direct', 'deterministic_formula'], autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
                  title: `开关电源高 di/dt 节点邻近敏感网络：${sw.net} ↔ ${sens.net}（间距 ${distMm} mm）`,
                  designators: [], nets: [sw.net, sens.net],
                  evidence: `开关节点 ${sw.net}（第 ${sw.layer} 层，(${milToMm(sw.x1Mil)}mm, ${milToMm(sw.y1Mil)}mm)）与敏感模拟/时钟/反馈网络 ${sens.net}（第 ${sens.layer} 层，(${milToMm(sens.x1Mil)}mm, ${milToMm(sens.y1Mil)}mm)）最近边缘间距仅 ${distMm} mm（< 1.0 mm），存在开关噪声容性/感性耦合风险（静态几何邻近检查，非 EMC 仿真）。`,
                  suggestion: `请将敏感网络 ${sens.net} 远离功率开关节点 ${sw.net}（建议间距 ≥ 2–3 mm 或以完整地层隔离）。`,
                  assumptions: '1.0 mm 为静态几何邻近警戒线（非 EMC 仿真）；若两层之间存在完整 GND 屏蔽平面或低开关频率轻载应用，可结合实测纹波评估。',
                  manualCheckStep: `定位第 ${sw.layer} 层开关节点 ${sw.net} 与第 ${sens.layer} 层敏感线 ${sens.net} 的最近平行段，核对间距与中间屏蔽地平面完整性。`,
                  structuredEvidence: {
                    target: `${sw.net} (L${sw.layer}) <-> ${sens.net} (L${sens.layer})`,
                    actualValue: `Edge-to-edge spacing ${distMm} mm`, allowedValue: '>= 1.0 mm minimum (>= 2–3 mm recommended)',
                    basis: 'Segment-to-segment physical clearance between SW node and sensitive net (not an EMC simulation)',
                    applicability: 'Switching regulator SW/PH/LX traces near FB/XTAL/ADC/VREF/analog traces',
                    impact: 'Switching dv/dt and di/dt coupling can destabilize feedback loops, clocks, or ADC readings',
                    remediation: `Separate ${sens.net} from ${sw.net} by >= 2 mm or shield with a GND plane`,
                  },
                });
                if (nextCnt >= sensNetCount) return true;
              }
            },
          );
        }
      }
    }
  }

  // 5b. Crystal-to-MCU pad layout distance
  if (pads.length > 0) {
    for (const c of snapshot.components) {
      if (!/^(?:y|x)\d+/i.test(c.designator) && !/xtal|crystal|晶振/i.test(`${c.partNumber} ${c.displayName}`)) continue;
      const xtalPads = padsByDes.get(c.designator);
      if (!xtalPads || xtalPads.length < 2) continue;
      const xtalNets = new Set(xtalPads.map((p) => p.net).filter((n) => n && !isGroundNet(n)));
      if (xtalNets.size === 0) continue;
      for (const ic of snapshot.components) {
        if (ic === c || !isIcOrActive(ic)) continue;
        const icPads = padsByDes.get(ic.designator);
        if (!icPads) continue;
        const matchedIcPads = icPads.filter((p) => xtalNets.has(p.net) && XTAL_PIN_RE.test(ic.pins.find((cp) => cp.number === p.pinNumber)?.name ?? ''));
        if (!matchedIcPads.length) continue;
        let minDistMil = Infinity;
        for (const xp of xtalPads) if (xtalNets.has(xp.net)) for (const ip of matchedIcPads) if (ip.net === xp.net) minDistMil = Math.min(minDistMil, Math.hypot(xp.xMil - ip.xMil, xp.yMil - ip.yMil));
        if (Number.isFinite(minDistMil) && minDistMil > 15 * MIL_PER_MM) {
          const distMm = milToMm(minDistMil);
          findings.push({
            ruleId: 'PCB-SWITCHING-NOISE-PROXIMITY', category: 'electrical', severity: 'medium', authority: 'L2', conclusion: 'RISK',
            factSources: ['eda_direct', 'deterministic_formula'], autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
            title: `晶振布局距主控时钟引脚过远：${c.designator} ↔ ${ic.designator}（${distMm} mm）`,
            designators: [c.designator, ic.designator], nets: Array.from(xtalNets),
            evidence: `晶振 ${c.designator} 与主控 ${ic.designator} 时钟焊盘物理间距达 ${distMm} mm（> 15 mm），过长晶振走线易引入寄生电容与电磁干扰导致停振或频偏。`,
            suggestion: `请将晶振 ${c.designator} 及负载电容就近布置在 ${ic.designator} 时钟引脚 5–10 mm 范围内，并在下方铺设完整地屏蔽。`,
          });
        }
      }
    }
  }

  // 6. PCB-ISOLATION-CLEARANCE (Layer-partitioned SpatialGrid2D + exact crossing check)
  const potential = (net: string) => options?.circuitContext ? options.circuitContext.resolveNetPotential(net) : parsePotentialFromNetName(net);
  const isHighVoltage = ({ net }: { net: string }) => {
    const v = potential(net);
    return v === null ? HIGH_VOLTAGE_HINT_RE.test(net) : Math.abs(v) >= 48;
  };
  if (segments.some(isHighVoltage) || vias.some(isHighVoltage) || pads.some(isHighVoltage)) {
    const label = (f: CopperFeature) => (f.kind === 'via' ? '过孔' : f.kind === 'pad' ? '焊盘' : '走线') + (f.id ? ' ' + f.id : '');
    const hvSegs: Array<{ seg: CopperFeature; voltageV: number | null }> = [];
    const lvByLayer = new Map<number, Array<{ seg: CopperFeature; voltageV: number }>>();
    for (const s of copperFeatures(segments, pads, vias, layerCount)) {
      const v = potential(s.net);
      if (isHighVoltage(s)) hvSegs.push({ seg: s, voltageV: v });
      else if (isGroundNet(s.net) || (v !== null && Math.abs(v) <= 24)) groupInto(lvByLayer, s.layer, { seg: s, voltageV: v ?? 0 });
    }
    if (hvSegs.length > 0) {
      const hvLayers = new Set(hvSegs.filter((h) => h.voltageV !== null).map((h) => h.seg.layer));
      const lvGridsByLayer = new Map<number, { items: Array<{ seg: CopperFeature; voltageV: number }>; incomplete: boolean; lvNetCount: number; grid: SpatialGrid2D; maxHalfW: number }>();
      for (const [layer, items] of lvByLayer.entries()) {
        if (hvLayers.has(layer)) lvGridsByLayer.set(layer, { items, incomplete: items.some((x) => x.seg.incomplete), lvNetCount: new Set(items.map((x) => x.seg.net)).size, ...buildSegmentGrid(items.map((x) => x.seg), 100) });
      }
      const reportedHvPairs = new Set<string>();
      const reportedByHvLayer = new Map<string, number>();
      for (const hv of hvSegs) {
        if (hv.voltageV === null) {
          if (!reportedHvPairs.has(`UNKNOWN|${hv.seg.net}`)) {
            reportedHvPairs.add(`UNKNOWN|${hv.seg.net}`);
            findings.push({
              ruleId: 'PCB-ISOLATION-CLEARANCE', category: 'electrical', severity: 'medium', authority: 'L2', conclusion: 'UNKNOWN',
              factSources: ['eda_direct', 'unknown_or_conflict'], autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
              title: `疑似高压/市电网络 ${hv.seg.net} 缺少工作电压，无法核算安全隔离间距`,
              designators: [], nets: [hv.seg.net],
              evidence: `网络 ${hv.seg.net}（第 ${hv.seg.layer} 层）名称提示高压或市电域，但未在工况（operatingConditions.railVoltages）中声明工作峰值电压与适用安规标准（如 IEC 62368-1 / IPC-2221B），不能使用任意默认阈值判定安全间距。`,
              suggestion: `请在 board policy 中声明 ${hv.seg.net} 的工作峰值电压、污染等级与目标安规标准，并复核与低压侧的电气间隙与爬电距离。`,
            });
          }
          continue;
        }
        const layerEntry = lvGridsByLayer.get(hv.seg.layer);
        const hvLayerKey = `${hv.seg.layer}|${hv.seg.net}`;
        if (!layerEntry || (reportedByHvLayer.get(hvLayerKey) ?? 0) >= layerEntry.lvNetCount) continue;
        if (hv.seg.incomplete || layerEntry.incomplete) options?.uncertain?.add('PCB-ISOLATION-CLEARANCE');
        if (hv.seg.incomplete) continue;
        options?.evaluated?.add('PCB-ISOLATION-CLEARANCE');
        const requiredMm = Math.abs(hv.voltageV) > 300 ? 2.5 : Math.abs(hv.voltageV) > 100 ? 1.5 : 0.6;
        const requiredMil = requiredMm * MIL_PER_MM;
        const pad = requiredMil + hv.seg.widthMil * 0.5 + layerEntry.maxHalfW;
        layerEntry.grid.query(
          Math.min(hv.seg.x1Mil, hv.seg.x2Mil) - pad, Math.min(hv.seg.y1Mil, hv.seg.y2Mil) - pad,
          Math.max(hv.seg.x1Mil, hv.seg.x2Mil) + pad, Math.max(hv.seg.y1Mil, hv.seg.y2Mil) + pad,
          (idx) => {
            const lv = layerEntry.items[idx], pairKey = `${hv.seg.net}|${lv.seg.net}`;
            if (lv.seg.incomplete || reportedHvPairs.has(pairKey)) return;
            const distMil = copperDistanceMil(hv.seg, lv.seg);
            if (distMil < requiredMil) {
              reportedHvPairs.add(pairKey);
              const nextCnt = (reportedByHvLayer.get(hvLayerKey) ?? 0) + 1;
              reportedByHvLayer.set(hvLayerKey, nextCnt);
              const distMm = milToMm(distMil);
              findings.push({
                ruleId: 'PCB-ISOLATION-CLEARANCE', category: 'electrical', severity: 'critical', authority: 'L1', conclusion: 'FAIL',
                factSources: ['eda_direct', 'deterministic_formula'], autoFixable: false, reviewStatus: 'CONFIRMED',
                title: `高压/隔离间距不足：${hv.seg.net}(${hv.voltageV}V) ↔ ${lv.seg.net}(${lv.voltageV}V) 仅 ${distMm} mm < ${requiredMm} mm`,
                designators: [], nets: [hv.seg.net, lv.seg.net],
                evidence: `第 ${hv.seg.layer} 层 ${hv.seg.net} 的${label(hv.seg)} 与 ${lv.seg.net} 的${label(lv.seg)} 边缘间距仅 ${distMm} mm，低于当前几何规则阈值 ${requiredMm} mm。此项仅比较同层铜形状，不判定整板安规合规性。`,
                suggestion: `请在第 ${hv.seg.layer} 层核对 ${label(hv.seg)} 与 ${label(lv.seg)} 的实际铜边间距及设计要求。`,
                structuredEvidence: {
                  target: `${hv.seg.net} (${hv.voltageV}V) <-> ${lv.seg.net} (${lv.voltageV}V) on L${hv.seg.layer}`,
                  actualValue: `${distMm} mm clearance`,
                  allowedValue: `>= ${requiredMm} mm (configured voltage tier)`,
                  basis: `Voltage-tiered clearance model (${hv.voltageV}V -> >=${requiredMm}mm); verify pollution degree & CTI`,
                  applicability: 'Same-layer traces, vias and pads between >=48V rail and <=24V/GND rail',
                  impact: 'Arcing, dielectric breakdown, or safety-compliance failure',
                  remediation: `Review spacing against the design requirements`,
                },
              });
              if (nextCnt >= layerEntry.lvNetCount) return true;
            }
          },
        );
      }
    }
  }

  // 7. PCB-THERMAL-VIA-INSUFFICIENT
  if (!partial.vias && pads.length > 0 && vias.length > 0) {
    const viaGrid = vias.length > 16 ? buildPointGrid(vias, (v) => v.xMil, (v) => v.yMil, 100) : null;
    for (const ic of snapshot.components) {
      if (!isIcOrActive(ic)) continue;
      const epPin = ic.pins.find((p) => EXPOSED_PAD_PIN_RE.test((p.name ?? '').trim()));
      const icPads = epPin ? padsByDes.get(ic.designator) : undefined;
      if (!epPin || !icPads) continue;
      const epPinNum = (epPin.number ?? '').trim().toUpperCase();
      const epPad = icPads.find((p) => (p.pinNumber ?? '').trim().toUpperCase() === epPinNum || ((p.padWidthMil ?? 0) >= 59 && (p.padHeightMil ?? 0) >= 59));
      if (!epPad) continue;
      const halfW = Math.max(30, (epPad.padWidthMil ?? 80) / 2 + 20);
      const halfH = Math.max(30, (epPad.padHeightMil ?? 80) / 2 + 20);
      options?.evaluated?.add('PCB-THERMAL-VIA-INSUFFICIENT');
      const matchesVia = (v: PcbViaRecord) => Math.abs(v.xMil - epPad.xMil) <= halfW && Math.abs(v.yMil - epPad.yMil) <= halfH && (!epPad.net || !v.net || v.net === epPad.net);
      let hasThermalVia = false;
      if (viaGrid) {
        viaGrid.query(epPad.xMil - halfW, epPad.yMil - halfH, epPad.xMil + halfW, epPad.yMil + halfH, (idx) => {
          if (matchesVia(vias[idx])) { hasThermalVia = true; return true; }
        });
      } else {
        hasThermalVia = vias.some(matchesVia);
      }
      if (!hasThermalVia) {
        findings.push({
          ruleId: 'PCB-THERMAL-VIA-INSUFFICIENT', category: 'dfm', severity: 'medium', authority: 'L2', conclusion: 'RISK',
          factSources: ['eda_direct'], autoFixable: false, reviewStatus: 'REVIEW_REQUIRED',
          title: `芯片散热焊盘（EP）未检测到散热过孔阵列：${ic.designator}`,
          designators: [ic.designator], componentIds: ic.uniqueId ? [ic.uniqueId] : undefined, nets: epPad.net ? [epPad.net] : [],
          evidence: `器件 ${ic.designator}(${ic.partNumber}) 底部散热焊盘 #${epPad.pinNumber}（第 ${epPad.layer} 层，坐标 (${milToMm(epPad.xMil)}mm, ${milToMm(epPad.yMil)}mm)）区域内检测到 0 颗散热过孔，热量无法有效传导至内层/底层铜箔（几何结构检查，非热仿真）。`,
          suggestion: `建议在 ${ic.designator} 散热焊盘内均匀布置 4–9 颗 0.3 mm 散热过孔连接至大面积铜箔（注意按工艺要求做好树脂塞孔或阻焊防漏锡）。`,
          assumptions: '静态过孔几何检查（非结温仿真）；极低功耗（< 0.2 W）器件可按实际温升与原厂封装建议评估是否可省去散热过孔。',
          manualCheckStep: `在 PCB 编辑器中定位 ${ic.designator} 底部 EP 焊盘 #${epPad.pinNumber}，确认过孔数量、孔径及背面散热铜皮连通性。`,
          structuredEvidence: {
            target: `${ic.designator} Exposed Pad #${epPad.pinNumber} on L${epPad.layer}`,
            actualValue: '0 thermal vias inside/adjacent to Exposed Pad',
            allowedValue: '>= 1 (typically 4–9) thermal vias tying EP to copper plane',
            basis: 'Exposed Pad thermal-via geometry check (not a thermal simulation)',
            applicability: 'Active ICs with an Exposed Pad (EP) on PCB',
            impact: 'Elevated RθJA thermal resistance and potential thermal shutdown under load',
            remediation: `Add a 0.3mm thermal via array under ${ic.designator} EP pad`,
          },
        });
      }
    }
  }

  // 8. PCB-USB-ESD-PLACEMENT: verify ESD protection sits near USB connector and ahead of protected IC
  if (!partial.pads && pads.length > 0 && snapshot.netlistSource !== 'canvas_fallback') {
    const USB_CONN_RE = /type[-_ ]?c|usbc|micro[-_ ]?usb|mini[-_ ]?usb|\busb\b/i;
    const USB_DATA_PIN_RE = /^(?:usb\d*[_-]?)?(?:d[+-]|dp\d*|dm\d*|ud[+-]|d_[pn])$/i;
    const ESD_DEV_RE = /\b(?:esd|tvs|rclamp|usblc|prtr|tpd\d|srv05|pesd|smf|smaj|smbj)\w*\b|静电|tvs/i;
    const centroidOf = (des: string, targetNets: Set<string>): { xMil: number; yMil: number } | null => {
      const list = padsByDes.get(des);
      if (!list?.length) return null;
      const onNet = list.filter((p) => p.net && targetNets.has(p.net));
      const use = onNet.length > 0 ? onNet : list;
      let sx = 0, sy = 0;
      for (const p of use) { sx += p.xMil; sy += p.yMil; }
      return { xMil: sx / use.length, yMil: sy / use.length };
    };
    const usbConns = snapshot.components.filter(
      (c) =>
        !isIcOrActive(c) &&
        USB_CONN_RE.test(`${c.designator} ${c.partNumber} ${c.displayName} ${c.footprint ?? ''}`) &&
        c.pins.some((p) => p.net && USB_DATA_PIN_RE.test((p.name ?? '').trim())),
    );
    const reportedEsd = new Set<string>();
    for (const conn of usbConns) {
      const dataNets = new Set(
        conn.pins
          .filter((p) => p.net && !isGroundNet(p.net) && !isPowerNet(p.net) && USB_DATA_PIN_RE.test((p.name ?? '').trim()))
          .map((p) => p.net.trim()),
      );
      if (dataNets.size === 0) continue;
      const connPt = centroidOf(conn.designator, dataNets);
      if (!connPt) continue;
      const esdDevices: typeof snapshot.components = [];
      const protectedIcs: typeof snapshot.components = [];
      for (const comp of snapshot.components) {
        if (comp === conn || comp.addIntoBom === false) continue;
        const sharesUsb = comp.pins.some((p) => p.net && dataNets.has(p.net.trim()));
        if (!sharesUsb) continue;
        const text = `${comp.partNumber} ${comp.displayName} ${comp.description ?? ''}`;
        if (ESD_DEV_RE.test(text)) esdDevices.push(comp);
        else if (isIcOrActive(comp)) protectedIcs.push(comp);
      }
      if (esdDevices.length === 0 || protectedIcs.length === 0) continue;
      for (const esd of esdDevices) {
        const esdPt = centroidOf(esd.designator, dataNets);
        if (!esdPt) continue;
        const distConnEsdMil = Math.hypot(esdPt.xMil - connPt.xMil, esdPt.yMil - connPt.yMil);
        let nearestIcDes = '';
        let nearestIcDistMil = Infinity;
        for (const ic of protectedIcs) {
          const icPt = centroidOf(ic.designator, dataNets);
          if (!icPt) continue;
          const d = Math.hypot(icPt.xMil - connPt.xMil, icPt.yMil - connPt.yMil);
          if (d < nearestIcDistMil) { nearestIcDistMil = d; nearestIcDes = ic.designator; }
        }
        options?.evaluated?.add('PCB-USB-ESD-PLACEMENT');
        const behindIc = Number.isFinite(nearestIcDistMil) && distConnEsdMil > nearestIcDistMil + 3 * MIL_PER_MM;
        const tooFarFromConn = distConnEsdMil > 15 * MIL_PER_MM;
        const key = `${conn.designator}|${esd.designator}`;
        if ((behindIc || tooFarFromConn) && !reportedEsd.has(key)) {
          reportedEsd.add(key);
          const distEsdMm = milToMm(distConnEsdMil);
          const distIcMm = Number.isFinite(nearestIcDistMil) ? milToMm(nearestIcDistMil) : null;
          const reason = behindIc
            ? `ESD 器件 ${esd.designator} 距 USB 母座 ${conn.designator} 为 ${distEsdMm} mm，远于被保护芯片 ${nearestIcDes} 到母座的距离（${distIcMm} mm），ESD 位于芯片后方，静电脉冲将先冲击芯片引脚`
            : `ESD 器件 ${esd.designator} 距 USB 母座 ${conn.designator} 达 ${distEsdMm} mm（> 15 mm），过长入口走线会增大寄生电感并削弱静电钳位效果`;
          findings.push({
            ruleId: 'PCB-USB-ESD-PLACEMENT',
            category: 'protocol',
            severity: 'medium',
            authority: 'L2',
            conclusion: 'RISK',
            factSources: ['eda_direct', 'deterministic_formula'],
            autoFixable: false,
            reviewStatus: 'REVIEW_REQUIRED',
            title: `USB ESD 防护器件布局位置不当：${esd.designator} 距 ${conn.designator} ${distEsdMm} mm`,
            designators: [conn.designator, esd.designator, ...(nearestIcDes ? [nearestIcDes] : [])],
            nets: Array.from(dataNets),
            evidence: `${reason}。`,
            suggestion: `请将 ESD 防护器件 ${esd.designator} 紧贴 USB 母座 ${conn.designator} 引脚放置（建议 <= 5–10 mm），使差分走线严格按「USB 母座 → ESD 焊盘 → 主控芯片」顺序穿行并就近打 GND 过孔。`,
            assumptions: '基于焊盘中心欧氏距离判定 ESD 相对 USB 母座与被保护芯片的位置关系（未做真实 ESD 瞬态波形仿真）；若板卡为非直线折叠绕线结构，请按实际走线路径顺序核对。',
            manualCheckStep: `在 PCB 视图中沿 ${Array.from(dataNets).join('/')} 走线从 ${conn.designator} 追踪至 ${nearestIcDes || '下游芯片'}，确认信号先经过 ${esd.designator} 焊盘（不留长 T 型分支）再进入芯片。`,
            structuredEvidence: {
              target: `${conn.designator} -> ${esd.designator} -> ${nearestIcDes || 'IC'} (${Array.from(dataNets).join(', ')})`,
              actualValue: `dist(${conn.designator}, ${esd.designator}) = ${distEsdMm} mm${distIcMm !== null ? `, dist(${conn.designator}, ${nearestIcDes}) = ${distIcMm} mm` : ''}`,
              allowedValue: `<= 15 mm from USB receptacle and closer than protected IC`,
              basis: 'Pad-centroid Euclidean placement ordering along USB D+/D- protection path',
              applicability: 'Boards with USB receptacle, ESD/TVS device, and protected IC on shared D+/D- nets',
              impact: 'Elevated residual clamping voltage and ESD energy reaching IC I/O pins first',
              remediation: `Relocate ${esd.designator} adjacent to ${conn.designator} ahead of ${nearestIcDes || 'IC'}`,
            },
          });
        }
      }
    }
  }
}
