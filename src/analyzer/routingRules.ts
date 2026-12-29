// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { matchDatasheetProfile } from '../datasheet/profileLoader.ts';
import type { DatasheetConstraintProfile } from '../datasheet/types.ts';
import type { BoardPolicy } from '../policy/boardPolicy.ts';
import type { CircuitContext } from './circuitContext.ts';
import { isCapacitor, isResistor } from './componentClassifiers.ts';
import { isGroundNet, isPositivePowerRailNet, parseResistanceOhms } from './netParsers.ts';
import { pointToSegmentDist, segmentCoordsDist } from './geometry2d.ts';
import { incompletePcbGeometry } from './pcbCopperGeometry.ts';
import { checkPcbNetOpen } from './pcbNetOpen.ts';
import { runPcbPhysicalRules } from './pcbPhysicalRules.ts';
import { runPcbPhysicalTraps } from './wave1_pcb_physical_traps.ts';
import type { AuditFinding } from './types.ts';

const MIL_PER_MM = 39.3701;
const DIFF_PAIR_RULES: ReadonlyArray<[RegExp, 'P' | 'N']> = [
  [/^(.*)(?:_|\b)(D\+|DP|USB_?DP|USB_?D\+|CAN_?H|CANH|TX\+|RX\+|TXP|RXP|ETH_?TXP|ETH_?RXP|485_?A|RS485_?A)$/, 'P'],
  [/^(.*)(?:_|\b)(D-|DM|USB_?DM|USB_?D-|CAN_?L|CANL|TX-|RX-|TXN|RXN|ETH_?TXN|ETH_?RXN|485_?B|RS485_?B)$/, 'N'],
];
const BUILTIN_CAP_RESONATOR_RE =
  /内置(?:负载)?电容|built[-_ ]?in\s*(?:load\s*)?cap|ceramic\s*resonator|陶瓷谐振器|\b(?:CSTCE|CSTNE|CSTCR|CSTNR|AWSCR|AWSZT|ZTT(?:CW|CR|CE|CS)?)/i;

// Sum each physically connected group of narrow tracks. This bounds the
// length of a continuous narrow path without assuming current sharing in pours.
function longestNarrowGroup(s: ProjectSnapshot, net: string, threshold: number, expected: number, count: number) {
  const traces = s.pcbTraceSegments;
  if (!traces || traces.length !== s.pcbRouting?.totalTraceSegments || incompletePcbGeometry(s).vias) return;
  const all = traces.filter(t => t.net === net);
  if (all.length !== count || all.some(t => t.estimatedSize || !(t.widthMil > 0))) return;
  const lines = all.filter(t => t.widthMil < threshold);
  if (!lines.length || lines.length > 1500) return;
  const lengths = lines.map(t => Math.hypot(t.x2Mil - t.x1Mil, t.y2Mil - t.y1Mil));
  if (Math.abs(lengths.reduce((a, b) => a + b, 0) - expected) > 0.051 + lines.length * 0.015) return;
  const parent = lines.map((_, i) => i);
  function root(i: number) {
    while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; }
    return i;
  }
  for (let i = 0; i < lines.length; i++) {
    const a = lines[i];
    for (let j = 0; j < i; j++) {
      const b = lines[j];
      if (a.layer === b.layer && segmentCoordsDist(a.x1Mil, a.y1Mil, a.x2Mil, a.y2Mil,
        b.x1Mil, b.y1Mil, b.x2Mil, b.y2Mil) <= (a.widthMil + b.widthMil) / 2 + 0.02) parent[root(i)] = root(j);
    }
  }
  for (const v of s.pcbVias ?? []) {
    if (v.net !== net || v.plated === false) continue;
    let first = -1;
    for (let i = 0; i < lines.length; i++) {
      const t = lines[i];
      if (v.layers && !v.layers.includes(t.layer)) continue;
      if (pointToSegmentDist(v.xMil, v.yMil, t.x1Mil, t.y1Mil, t.x2Mil, t.y2Mil) > (v.diameterMil + t.widthMil) / 2 + 0.02) continue;
      if (first < 0) first = i;
      else parent[root(i)] = root(first);
    }
  }
  const groups = new Map<number, number>();
  lengths.forEach((len, i) => groups.set(root(i), (groups.get(root(i)) ?? 0) + len));
  return { longest: Math.max(...groups.values()), count: groups.size, inner: lines.some(t => t.layer >= 15) };
}

function estimateIpc2221CurrentA(widthMil: number, copperOz = 1): number {
  const areaMil2 = Math.max(0.5, widthMil) * 1.378 * Math.max(0.5, copperOz);
  return Number((0.048 * Math.pow(10, 0.44) * Math.pow(areaMil2, 0.725)).toFixed(2));
}

function extractDiffPairKey(netName: string): { base: string; polarity: 'P' | 'N'; family: string } | null {
  const upper = netName.trim().toUpperCase();
  for (const [re, polarity] of DIFF_PAIR_RULES) {
    const m = upper.match(re);
    if (!m) continue;
    const s = m[2];
    const family = s.includes('CAN') ? 'CAN' : s.includes('485') ? 'RS485' : s.includes('TX') ? 'TX' : s.includes('RX') ? 'RX' : 'USB_D';
    return { base: `${m[1]}::${family}`, polarity, family };
  }
  return null;
}

export function runRoutingRules(
  snapshot: ProjectSnapshot,
  findings: AuditFinding[],
  options?: {
    policy?: BoardPolicy;
    trustedProfiles?: DatasheetConstraintProfile[];
    circuitContext?: CircuitContext;
    evaluated?: Set<string>; uncertain?: Set<string>;
    includePcb?: boolean;
    includeSch?: boolean;
  },
): void {
  const pcb = snapshot.pcbRouting;
  const sch = snapshot.schRouting;
  const copperOz = options?.policy?.operatingConditions?.pcbCopperOz ?? 1;
  const includePcb = options?.includePcb ?? true;
  const includeSch = options?.includeSch ?? true;

  if (includePcb && pcb?.hasRouting) {
    checkPcbNetOpen(snapshot, findings, options?.evaluated, options?.uncertain);
    const narrowPowerNets: Array<{ net: string; minWidthMil: number; narrowMm: number; ampA: number; group?: ReturnType<typeof longestNarrowGroup> }> = [];
    const extremeTraceNets: string[] = [];
    const upchargeTraceNets: string[] = [];
    const layerCount = options?.policy?.operatingConditions?.pcbLayers ?? snapshot.pcbStackup?.enabledCopperLayerCount ?? snapshot.pcbStackup?.layerCount ?? pcb.copperLayerCount ?? 2;
    const isMultilayer = layerCount >= 4;
    const isSixPlusLayer = layerCount >= 6;
    const pairBuckets = new Map<string, { P?: { net: string; len: number }; N?: { net: string; len: number } }>();

    for (const tr of pcb.netTraces) {
      const sub8 = tr.sub8MilLengthMil ?? tr.narrowLengthMil;
      if (!(isMultilayer && isGroundNet(tr.net))) {
        if (isPositivePowerRailNet(tr.net) || isGroundNet(tr.net)) options?.evaluated?.add('PCB-POWER-TRACE-TOO-NARROW');
        const triggered = isSixPlusLayer
          ? tr.minWidthMil < 5 && tr.sub5MilLengthMil >= 10 * MIL_PER_MM
          : tr.minWidthMil < 8 && sub8 >= 10 * MIL_PER_MM;
        if (triggered && (isPositivePowerRailNet(tr.net) || isGroundNet(tr.net))) {
          const group = longestNarrowGroup(snapshot, tr.net, isSixPlusLayer ? 5 : 8, isSixPlusLayer ? tr.sub5MilLengthMil : sub8, tr.segmentCount);
          narrowPowerNets.push({
            group,
            net: tr.net,
            minWidthMil: tr.minWidthMil,
            narrowMm: Number(((isSixPlusLayer ? tr.sub5MilLengthMil : sub8) / MIL_PER_MM).toFixed(1)),
            ampA: estimateIpc2221CurrentA(tr.minWidthMil, copperOz),
          });
        }
      }
      if (tr.sub3p5MilLengthMil >= 10) extremeTraceNets.push(`${tr.net} (${tr.minWidthMil}mil)`);
      else if (tr.sub5MilLengthMil >= 20) upchargeTraceNets.push(`${tr.net} (${tr.minWidthMil}mil)`);

      const parsed = extractDiffPairKey(tr.net);
      if (parsed && parsed.family !== 'CAN' && parsed.family !== 'RS485') {
        const bucket = pairBuckets.get(parsed.base) ?? {};
        bucket[parsed.polarity] = { net: tr.net, len: tr.totalLengthMil };
        pairBuckets.set(parsed.base, bucket);
      }
    }

    if (pcb.netTraces.length || pcb.totalVias > 0) options?.evaluated?.add('PCB-JLCPCB-PROCESS-UPCHARGE');
    const powerTraceMinMil = isSixPlusLayer ? 5 : 8;
    for (const item of narrowPowerNets) {
      const group = item.group;
      const dispersed = group && group.count > 1 && group.longest < 10 * MIL_PER_MM;
      findings.push({
        ruleId: 'PCB-POWER-TRACE-TOO-NARROW', severity: dispersed ? 'medium' : 'high', authority: 'L2', conclusion: 'RISK', reviewStatus: 'REVIEW_REQUIRED', category: 'electrical',
        title: `电源/地网络细线累计长度偏大：${item.net}（最细 ${item.minWidthMil} mil）`,
        evidence: `PCB 网络 ${item.net} 存在累计 ${item.narrowMm} mm 长度的走线宽度小于 ${powerTraceMinMil} mil（最细仅 ${item.minWidthMil} mil，${group?.inner ? '包含内层走线，须按各层实际铜厚及分支电流复核' : `按 IPC-2221 外层 ${copperOz}oz 铜厚 ΔT=10°C 估算约 ${item.ampA} A，仅作参考`}）。${group ? `按同层接触和过孔连接分为 ${group.count} 组，最大一组细线合计 ${(group.longest / MIL_PER_MM).toFixed(2)} mm。未计算焊盘与铺铜分流，需结合实际电流复核。` : '当前数据不足以区分分支和连续主干，保留累计长度预警。'}`,
        suggestion: `请结合实际负载电流复核温升与压降；若承载较大电流，建议将 ${item.net} 主干走线加粗至 20–30 mil 以上或采用铺铜并联。`,
        assumptions: group?.inner ? '内层铜厚与散热条件可能不同，不套用外层载流估算。' : `基于 IPC-2221 外层 ${copperOz}oz 铜厚 ΔT=10°C 估算；若实际为小电流采样/偏置支路、使用 2oz 铜厚或已由同网铺铜分流，可通过 board policy 声明工况或豁免。`,
        manualCheckStep: `在嘉立创 EDA PCB 视图中高亮网络 ${item.net}，定位最细线段（${item.minWidthMil} mil），核对该支路实际峰值电流与温升余量。`,
        designators: [], nets: [item.net], autoFixable: false,
      });
    }

    const unroutedItems = (snapshot.pcbDrcItems ?? []).filter((d) =>
      /unrouted|incomplete|ratline|未布通|飞线|未连/i.test(`${d.ruleName} ${d.errorType} ${d.explanation}`),
    );
    if (typeof pcb.unroutedRatlineCount === 'number') options?.evaluated?.add('PCB-UNROUTED-RATLINE');
    const totalUnrouted = Math.max(unroutedItems.length, pcb.unroutedRatlineCount ?? 0);
    if (totalUnrouted > 0) {
      const sampleNets = Array.from(new Set(unroutedItems.map((d) => d.obj1 || d.obj2 || '').filter(Boolean))).slice(0, 8);
      findings.push({
        ruleId: 'PCB-UNROUTED-RATLINE', severity: 'high', category: 'dfm',
        title: `PCB 存在 ${totalUnrouted} 处未布通飞线`,
        evidence: `检测到未完成布线的飞线/断连网络（${sampleNets.length > 0 ? `示例：${sampleNets.join(', ')}` : '见 PCB 飞线视图'}），直接打样会导致电路断路。`,
        suggestion: '请在嘉立创 EDA PCB 视图中检查剩余飞线（Ratlines）并全部布通，或执行 GND 敷铜重建后复扫。',
        designators: [], nets: sampleNets, autoFixable: false,
      });
    }

    if (pcb.totalVias > 0 && pcb.annularRingVias) options?.evaluated?.add('PCB-VIA-ANNULAR-RING-SMALL');
    const minAnnularMil = isMultilayer ? 1.9 : 3.85;
    const minAnnularMm = (minAnnularMil / MIL_PER_MM).toFixed(2);
    const annularVias = (pcb.annularRingVias ?? []).filter((v) => v.diameterMil > 0 && (v.diameterMil - v.holeDiameterMil) / 2 < minAnnularMil);
    if (annularVias.length > 0) {
      const broken = annularVias.find(v => v.holeDiameterMil >= v.diameterMil);
      const s = broken ?? annularVias[0];
      const ringMm = (((s.diameterMil - s.holeDiameterMil) / 2) / MIL_PER_MM).toFixed(5);
      findings.push({
        conclusion: broken ? 'FAIL' : 'RISK',
        ruleId: 'PCB-VIA-ANNULAR-RING-SMALL', severity: 'high', category: 'dfm',
        title: `PCB 存在 ${annularVias.length} 颗过孔焊环（Annular Ring）小于 ${minAnnularMm} mm`,
        evidence: `部分过孔焊盘外径与钻孔内径余量不足（示例内径 ${(s.holeDiameterMil / MIL_PER_MM).toFixed(2)} mm / 外径 ${(s.diameterMil / MIL_PER_MM).toFixed(2)} mm，单边焊环约 ${ringMm} mm < ${minAnnularMm} mm）。筛查线为 ${minAnnularMil} mil，${broken ? '存在无正焊环的过孔。' : '请按实际板厂公差复核，尚未确认破盘。'}`,
        suggestion: '建议将过孔外径增大至孔径 + 0.25~0.30 mm 以上（如 0.3 mm 孔配 0.6 mm 焊盘，或 0.2 mm 孔配 0.45 mm 焊盘）。',
        designators: [], nets: annularVias.map((v) => v.net).filter(Boolean).slice(0, 5), autoFixable: false,
      });
    }

    for (const { P, N } of pairBuckets.values()) {
      if (!P || !N || P.len < 400 || N.len < 400) continue;
      options?.evaluated?.add('PCB-DIFF-PAIR-LENGTH-MISMATCH');
      const diffMil = Math.abs(P.len - N.len);
      const maxLen = Math.max(P.len, N.len);
      if (diffMil >= 15 * MIL_PER_MM && diffMil / maxLen > 0.25) {
        findings.push({
          ruleId: 'PCB-DIFF-PAIR-LENGTH-MISMATCH', severity: 'medium', authority: 'L3', conclusion: 'RISK', category: 'electrical',
          title: `差分对走线长度差过大：${P.net} / ${N.net}`,
          evidence: `差分对 ${P.net} (${(P.len / MIL_PER_MM).toFixed(1)} mm) 与 ${N.net} (${(N.len / MIL_PER_MM).toFixed(1)} mm) 长度相差 ${(diffMil / MIL_PER_MM).toFixed(1)} mm（相差 ${Math.round((diffMil / maxLen) * 100)}%，超过 25% 阈值），可能导致高速信号眼图劣化或通信不稳定。`,
          suggestion: '建议在嘉立创 EDA 中使用「差分对布线」与「蛇形等长」工具，将长度差控制在 2 mm 以内。',
          assumptions: '仅针对长度 >= 10 mm 且长度差 >= 15 mm (>25%) 的高速差分对（已豁免低速 CAN/RS-485）；USB 2.0 FS (12 Mbps) 容限较宽，HS (480 Mbps) 与以太网要求更严。',
          manualCheckStep: `在 PCB 中选中 ${P.net} 与 ${N.net} 查看总布线长度，结合目标接口速率标准核对对内等长公差。`,
          designators: [], nets: [P.net, N.net], autoFixable: false,
        });
      }
    }

    const filteredUpchargeVias = isSixPlusLayer
      ? pcb.upchargeVias.filter((v) => v.holeDiameterMil < 7.8 || (v.diameterMil > 0 && v.diameterMil < 13.7))
      : isMultilayer
        ? pcb.upchargeVias.filter((v) => v.holeDiameterMil < 7.8 || (v.diameterMil > 0 && v.diameterMil < 17.5))
        : pcb.upchargeVias;
    const effectiveUpchargeTraces = isMultilayer ? [] : upchargeTraceNets;
    const viaTarget = isSixPlusLayer ? '0.20/0.35' : isMultilayer ? '0.20/0.45' : '0.30/0.45';
    const countLabel = (snapshot.pcbVias?.length ?? 0) < pcb.totalVias ? '已知至少' : '共';

    if (extremeTraceNets.length > 0 || pcb.extremeVias.length > 0) {
      const parts = [
        ...(extremeTraceNets.length > 0 ? [`走线 < 3.5 mil：${extremeTraceNets.slice(0, 5).join(', ')}`] : []),
        ...(pcb.extremeVias.length > 0 ? [`过孔孔径 < 0.15 mm 或外径 < 0.25 mm（${countLabel} ${pcb.extremeVias.length} 颗）`] : []),
      ];
      findings.push({
        ruleId: 'PCB-JLCPCB-PROCESS-UPCHARGE', severity: 'high', category: 'dfm',
        title: 'PCB 线宽/过孔超出嘉立创常规制造极限',
        evidence: `检测到超高精度工艺特征：${parts.join('；')}。可能无法通过常规工艺审核或产生高额加急/特种工艺费。`,
        suggestion: `核对 ${layerCount} 层板的线宽、过孔内外径和表面处理选项，确认板厂能否采用所需的精细工艺。`,
        designators: [], nets: pcb.extremeVias.map((v) => v.net).filter(Boolean).slice(0, 5), autoFixable: false,
      });
    } else if (effectiveUpchargeTraces.length > 0 || filteredUpchargeVias.length > 0) {
      const parts = [
        ...(effectiveUpchargeTraces.length > 0 ? [`双面板走线 < 5 mil（${effectiveUpchargeTraces.slice(0, 5).join(', ')}）`] : []),
        ...(filteredUpchargeVias.length > 0 ? [`过孔内径或外径低于 ${layerCount} 层板费用筛查参考值 ${viaTarget} mm（${countLabel} ${filteredUpchargeVias.length} 颗，示例内径 ${(filteredUpchargeVias[0].holeDiameterMil / MIL_PER_MM).toFixed(2)} mm）`] : []),
      ];
      findings.push({
        ruleId: 'PCB-JLCPCB-PROCESS-UPCHARGE', severity: 'low', authority: 'L4', conclusion: 'RISK', category: 'dfm',
        title: '嘉立创免费/常规打样工艺加价提示（线宽或过孔偏小）',
        evidence: `检测到可能触发嘉立创工艺加价的布线参数：${parts.join('；')}。`,
        suggestion: `请按实际叠层和孔径核对报价。费用筛查采用 ${layerCount} 层板过孔内径/外径 ${viaTarget} mm 作为参考，实际收费以板厂报价为准。`,
        designators: [], nets: filteredUpchargeVias.map((v) => v.net).filter(Boolean).slice(0, 5), autoFixable: false,
      });
    }
  }

  if (includePcb) {
    const enabledCu = snapshot.pcbStackup?.enabledCopperLayerCount;
    const physicalCu = snapshot.pcbStackup?.physicalCopperLayerCount;
    if (
      typeof enabledCu === 'number' && enabledCu > 0 &&
      typeof physicalCu === 'number' && physicalCu > 0 &&
      enabledCu !== physicalCu
    ) {
      const enabledNames = (snapshot.pcbStackup?.enabledCopperLayers ?? []).map((l) => l.name).filter(Boolean).join(', ');
      findings.push({
        ruleId: 'PCB-STACKUP-LAYER-MISMATCH',
        category: 'dfm',
        severity: 'medium',
        authority: 'L2',
        conclusion: 'RISK',
        reviewStatus: 'REVIEW_REQUIRED',
        factSources: ['eda_direct'],
        title: `PCB 启用铜层数与物理叠层配置不一致（图层启用 ${enabledCu} 层 vs 物理叠层 ${physicalCu} 层）`,
        evidence: `嘉立创 EDA 图层管理器当前启用了 ${enabledCu} 个铜层${enabledNames ? `（${enabledNames}）` : ''}，但物理叠层管理器（getStackup）记录为 ${physicalCu} 个铜层；两者不一致会导致阻抗计算基准失真或导出制版参数与预期层数不符。`,
        suggestion: '请在嘉立创 EDA 专业版「设计 → 图层与元素 / 叠层管理器」中同步更新物理叠层层数、板厚与介质参数后再导出 Gerber。',
        assumptions: 'EasyEDA Pro 的图层启用列表（pcb_Layer.getAllLayers）与物理叠层管理器（pcb_Layer.getStackup）为独立数据结构；仅当两者均有采集值且不一致时触发。',
        manualCheckStep: '打开 PCB 编辑器「图层与元素」确认启用信号层数量，再打开「叠层管理器」确认铜箔层数与阻抗叠层模板一致。',
        designators: [],
        nets: [],
        autoFixable: false,
      });
    }
    runPcbPhysicalRules(snapshot, findings, options);
    runPcbPhysicalTraps(snapshot, findings, options);
  }
  if (!includeSch) return;

  if (sch) {
    if (sch.detachedNetLabels.length > 0) {
      const uniqueNets = Array.from(new Set(sch.detachedNetLabels.map((d) => d.net))).slice(0, 8);
      findings.push({
        ruleId: 'SCH-DETACHED-NET-LABEL', severity: 'high', category: 'electrical',
        title: `原理图存在 ${sch.detachedNetLabels.length} 处未贴合导线的悬空网络标签/端口`,
        evidence: `网络标签/端口（${uniqueNets.join(', ')}）未贴合任何原理图导线端点，容易造成「看起来连上了但实际断路」的隐性故障。`,
        suggestion: '请在嘉立创 EDA 原理图中放大检查上述网络标签/电源端口，确保其电气锚点精确对齐导线或引脚端点。',
        designators: sch.detachedNetLabels.map((d) => d.designator).filter((x): x is string => Boolean(x)), nets: uniqueNets, autoFixable: false,
      });
    }
    const schHasWireWarning =
      !snapshot.schDrcPassed || Boolean(snapshot.schDrcDegraded) || (snapshot.schDrcItems ?? []).some((i) => /wire|unconnect|dangle|悬空|未连/i.test(i.rule));
    if (sch.danglingWireEndpoints.length > 0 && schHasWireWarning) {
      const samplePts = sch.danglingWireEndpoints.slice(0, 5).map((p) => `第${p.pageIndex}页(${p.x},${p.y})${p.net ? `[${p.net}]` : ''}`).join('、');
      findings.push({
        ruleId: 'SCH-DANGLING-WIRE', severity: 'medium', category: 'electrical',
        title: `原理图检测到 ${sch.danglingWireEndpoints.length} 处悬空导线端点`,
        evidence: `部分原理图导线端点未连接到任何器件引脚、网络端口或其它导线（示例：${samplePts}）。`,
        suggestion: '请检查这些导线末端是否漏接引脚或未对齐格点；若为多余线段请删除，避免误导排查。',
        designators: [], nets: Array.from(new Set(sch.danglingWireEndpoints.map((p) => p.net).filter((x): x is string => Boolean(x)))).slice(0, 6), autoFixable: false,
      });
    }
  }

  // Passive High-Frequency Crystal Load Capacitor Check (reuse circuitContext.netToComponents when present)
  if (snapshot.netlistSource !== 'canvas_fallback') {
    const netToComps = options?.circuitContext?.netToComponents ?? (() => {
      const m = new Map<string, typeof snapshot.components>();
      for (const comp of snapshot.components) {
        for (const pin of comp.pins) {
          if (!pin.net) continue;
          let list = m.get(pin.net);
          if (!list) m.set(pin.net, (list = []));
          if (!list.includes(comp)) list.push(comp);
        }
      }
      return m;
    })();

    for (const c of snapshot.components) {
      if (!/^[YX]\d+$/.test(c.designator.trim().toUpperCase())) continue;
      if (c.pins.some((p) => /^(VCC|VDD|VIO|VIN)$/i.test(p.name.trim()))) continue;
      const textBlob = `${c.value ?? ''} ${c.displayName} ${c.partNumber}`;
      if (!/\b\d+(?:\.\d+)?\s*MHz\b/i.test(textBlob)) continue;
      if (BUILTIN_CAP_RESONATOR_RE.test(`${textBlob} ${c.description ?? ''} ${c.footprint ?? ''}`)) continue;
      if (c.pins.length === 3 && c.pins.some((p) => (p.net && isGroundNet(p.net)) || /^gnd$/i.test(p.name.trim()))) continue;

      const signalPins = c.pins.filter((p) => p.net && !isGroundNet(p.net) && !isPositivePowerRailNet(p.net) && !/^(GND|VSS|CASE|SHIELD|NC)$/i.test(p.name.trim()));
      if (signalPins.length < 2) continue;

      const missingCapNets: string[] = [];
      let connectsToMcu = false, hasInternalCapsIc = false, hasHighSeriesR = false;
      for (const sp of signalPins.slice(0, 2)) {
        const directPeers = netToComps.get(sp.net) ?? [];
        const seriesPeers = options?.circuitContext
          ? options.circuitContext.findConnectedPeersThroughSeries(sp.net, 100)
          : directPeers.map((comp) => ({ comp, viaNet: sp.net, viaSeriesOhms: 0 }));
        if (directPeers.some((peer) => isResistor(peer) && ((parseResistanceOhms(peer) ?? Infinity) > 100))) hasHighSeriesR = true;
        for (const { comp: peer } of seriesPeers) {
          if (options?.trustedProfiles && matchDatasheetProfile(peer, options.trustedProfiles)?.hasInternalXtalLoadCaps) hasInternalCapsIc = true;
          if (/^(STM32|ESP32|ESP8266|RP2040|ATMEGA|TMS320|ATTINY)/i.test(`${peer.partNumber} ${peer.displayName}`.trim())) connectsToMcu = true;
        }
        if (!seriesPeers.some(({ comp: peer }) => isCapacitor(peer) && peer.pins.some((pp) => isGroundNet(pp.net)))) missingCapNets.push(sp.net);
      }

      if (connectsToMcu && !hasHighSeriesR && !hasInternalCapsIc) options?.evaluated?.add('ELEC-XTAL-LOAD-CAP-MISSING');
      if (missingCapNets.length > 0 && connectsToMcu && !hasHighSeriesR && !hasInternalCapsIc) {
        findings.push({
          ruleId: 'ELEC-XTAL-LOAD-CAP-MISSING', severity: 'high', category: 'electrical',
          title: `无源晶振 ${c.designator} 缺少对地起振负载电容`,
          evidence: `无源高频晶振 ${c.designator} (${c.value || c.partNumber}) 的谐振网络 ${missingCapNets.join('、')} 未检测到对地负载电容，极易导致单片机或 USB 芯片时钟不起振。`,
          suggestion: '请在晶振两脚与 GND 之间各就近并联一颗 12pF–22pF（依手册 CL 参数计算）陶瓷负载电容。',
          designators: [c.designator], nets: missingCapNets, autoFixable: false,
        });
      }
    }
  }
}
