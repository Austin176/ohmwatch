// SPDX-License-Identifier: AGPL-3.0-only
import { isGroundNet } from '../../../src/netClass.ts';
import { augmentTerminal } from './terminalBench.ts';
import { augmentMic } from './micBench.ts';
import { augmentSwitches } from './switchBench.ts';
import { augmentProbe } from './probeBench.ts';
import { augmentCell } from './cellBench.ts';
import { augmentPixel } from './pixelBench.ts';
import { augmentDifferentialPorts } from './differentialPorts.ts';
import { augmentContactLoops } from './contactBench.ts';
import { augmentAmplifiers } from './amplifierBench.ts';
import { augmentRS485 } from './differentialBench.ts';
import { augmentCrystals } from './crystalBench.ts';
import { augmentAccess } from './accessBench.ts';
import { augmentBridges } from './bridgeBench.ts';
import { augmentDiscretes } from './discreteBench.ts';
import { augmentLogic } from './functionalBench.ts';
import { addChannelModels, qualifyLdo } from './measuredBench.ts';
import { augmentContacts } from './contactNetwork.ts';
import { augmentPoweredSPI } from './poweredSPI.ts';
import { augmentThermal } from './thermalBench.ts';
import { augmentNand } from './nandBench.ts';
import {groundContacts,type Pad} from './groundContact.ts';
import {augmentOpenPorts} from './openPorts.ts';
import {augmentLocalWire} from './localWire.ts';
import { augmentPortLoads } from './portLoads.ts';
import { augmentExtra } from './extraDevices.ts';
import { appendBoardPower } from './boardPower.ts';
import { fixedCodeVoltage, powerFamily } from './devicePorts.ts';
import { enrichGraph } from './interfaceBench.ts';
import { BUILTIN_DATASHEET_PROFILES } from '../../../src/datasheet/builtinProfiles.ts';
import { physicalRefs, type Part } from './edaCircuit.ts';
import { isPopulated } from '../../../src/analyzer/componentClassifiers.ts';
import { parsePassiveValue } from '../../../src/analyzer/netParsers.ts';

type Pin = NonNullable<Part['pins']>[number] & {
  scope?: string;
  netId?: string;
  electricalType?: string;
  allowOpen?: boolean;
  noConnect?: boolean;
};
export type GraphSource = Omit<Part, 'pins'> & {
  uncertainPinsOnly?: boolean;
  connectionHint?: 'pushbutton' | 'indicator';
  libraryFootprint?: string;
  boardId?: string;
  page?: string;
  x?: number;
  y?: number;
  rotation?: number;
  mirrored?: boolean;
  fitted?: boolean;
  addIntoBom?: boolean;
  libraryValue?: string;
  description?: string;
  pins?: Pin[];
};
type Endpoint = Pin & { role: string; node: string; ref: string; evidence: string; confidence: number };
export type GraphPart = GraphSource & {
  id: string;
  kind: string;
  si?: number;
  valueSource?: string;
  nodes: string[];
  fitted: boolean;
  units: GraphSource[];
  endpoints: Endpoint[];
  issues: string[];
  inputConflicts?: string[];
  pinReviews?: string[];
  adjacentModule?: string;
};
export type GraphNet = {
  id: string;
  name: string;
  scope?: string;
  boardId?: string;
  ground: boolean;
  members: string[];
  pins: Endpoint[];
  sources: string[];
  loads: string[];
};
import type { GraphModule, RegulatorStep } from '../../../src/application/simulationTypes.ts';
export type { GraphModule } from '../../../src/application/simulationTypes.ts';
export type UniversalGraph = {
  parts: GraphPart[];
  nets: GraphNet[];
  modules: GraphModule[];
  unclassified: string[];
  pcbEvidence?: ReturnType<typeof pinEvidence>;
  emptyPads?: import('../../../src/application/simulationTypes.ts').EmptyPad[];
};
const profiles = BUILTIN_DATASHEET_PROFILES.map((profile) => ({
  profile,
  re: new RegExp(profile.partNumberRegex, 'i'),
}));
function deviceProfile(p: GraphPart) {
  if (!p.partNumber) return;
  const hits = profiles.filter(({ re }) => re.test(p.partNumber!));
  if (hits.length === 1) return hits[0].profile;
}
const unique = (items: string[]) => [...new Set(items.filter(Boolean))];
const groundPin = /^(?:0|(?:[ADPS]|PG)?GND\d*|[AD]?VSS\d*|VSSA|VSSD)$/i;
const pinName = (n: string) =>
  n
    .trim()
    .toUpperCase()
    .replace(/[\s_]/g, '')
    .replace(/[–−－]/g, '-')
    .replace(/＋/g, '+');
function role(name: string) {
  const n = pinName(name);
  if (n === 'VSS') return 'GND';
  if (/^(VIN|PVIN|AVIN|VCC|VDD|VDDA|DVDD|AVDD|VBUS|VSYS|VDDIO)\d*$/.test(n)) return 'VIN';
  if (/^(SW|LX|PH)\d*$/.test(n)) return 'SW';
  if (/^(VOUT|OUT|VO)\d*$/.test(n)) return 'OUT';
  if (/^(EN|ENABLE|SHDN)\d*$/.test(n)) return 'EN';
  if (/^(PG|PGOOD|POWERGOOD)$/.test(n)) return 'PG';
  if (/^(FB|VFB|ADJ)$/.test(n)) return 'FB';
  if (/^(RESET|RST|NRST|RESET#)$/.test(n)) return 'RESET';
  return n;
}
function identify(p: GraphSource) {
  const text = [p.displayName, p.partClass, p.description, p.partNumber].join(' ');
  const label = p.displayName?.trim() ?? '';
  const v = p.value?.trim() || (/^\d+(?:\.\d+)?\s*(?:[pnumµμkKMG]?[FHΩ]|[kKMR])$/i.test(label) ? label : '');
  if ((p.pins?.length ?? 0) <= 4 && /晶振|crystal|oscillator/i.test(text)) return { kind: 'Crystal device' };
  if (/轻触开关|按钮|push.?button/i.test(text)) return { kind: 'Button' };
  if (/压敏电阻|\bvaristor\b/i.test(text)) return { kind: 'Varistor' };
  if (p.partNumber === 'BLM21PG221SN1D') return { kind: 'Boundary' };
  if (/磁珠|ferrite|net[ -]?tie/i.test(text)) return { kind: 'Boundary' };
  if (p.pins?.length === 2) {
    const refKind = p.designator.match(/^([RCL])(?:\d|_)/i)?.[1].toUpperCase();
    const kind = refKind ?? (
      /电容|capacitor|\bCAP\b/i.test(text) || /(?:[\dµμupnm]F|[皮纳微毫]法)(?=$|[\s/±])/i.test(v)
        ? 'C'
        : /电感|inductor/i.test(text) || /(?:[\dµμupnm]H|[皮纳微毫]亨)(?=$|[\s/±])/i.test(v)
          ? 'L'
          : /电阻|resistor|\bRES\b/i.test(text) || /(?:Ω|Ω|欧姆?|ohms?|\d[Rr]\d*|^\d+(\.\d+)?[kK]\d*)(?=$|[\s/±])/i.test(v)
            ? 'R'
            : p.footprint?.match(/^([RCL])[_-]?\d/i)?.[1]?.toUpperCase());
    if (kind === 'R' || kind === 'C' || kind === 'L') {
      const parsed = parsePassiveValue(kind, p.value?.trim() || label);
      return { kind, si: parsed?.si, valueSource: parsed && (p.value?.trim() ? 'value' : 'displayName') + ':' + parsed.source };
    }
  }
  return { kind: 'Unknown' };
}

// EDA auto-numbers unnamed nets independently. Accept an alias only when
// both complete sets of physical terminals agree, including repeated copper pads.
function generatedAliases(input: GraphSource[], pads: readonly Pad[], ref: ReturnType<typeof physicalRefs>) {
  const sch = new Map<string, Set<string>>(), pcb = new Map<string, Set<string>>();
  if (!pads.length || new Set(input.map(p => p.boardId)).size > 1) return new Map<string, string>();
  function record(map: typeof sch, net: string, ref: string, number: string) {
    if (!map.has(net)) map.set(net, new Set());
    map.get(net)!.add(ref && number?.trim() ? JSON.stringify([ref, number.trim()]) : '');
  }
  for (const p of input) for (const pin of p.pins ?? [])
    if (/^\$N_P\d+_\d+$/.test(pin.net)) record(sch, pin.net, ref(p), pin.number ?? '');
  const assigned = new Map<string,string>(), conflicts = new Set<string>();
  for (const pad of pads) {
    const terminal = JSON.stringify([ref(pad), pad.pinNumber?.trim()]);
    const prior = assigned.get(terminal);
    if (prior !== undefined && prior !== pad.net) conflicts.add(terminal);
    assigned.set(terminal, pad.net);
    if (/^\$\d+N\d+$/.test(pad.net)) record(pcb, pad.net, ref(pad), pad.pinNumber);
  }
  const signature = (pins: Set<string>) => JSON.stringify([...pins].sort());
  function byPins(nets: typeof sch) {
    const names = new Map<string, string>();
    for (const [name, pins] of nets) {
      if (pins.size < 2 || pins.has('') || [...pins].some(pin => conflicts.has(pin))) continue;
      const key = signature(pins);
      names.set(key, names.has(key) ? '' : name);
    }
    return names;
  }
  const names = byPins(sch);
  const aliases = new Map<string, string>();
  for (const [key, net] of byPins(pcb)) {
    const name = names.get(key);
    if (name && net) aliases.set(net, name);
  }
  return aliases;
}

// Keep the actual PCB net name for review. Matching a name or an exact
// generated-net signature is evidence of assignment, not copper continuity.
function pinEvidence(parts: GraphPart[], pads: readonly Pad[], ref: ReturnType<typeof physicalRefs>,
  aliases: Map<string,string>) {
  const out: Record<string,{ net:string; pcbDesignator?:string }> = {};
  if (!pads.length || new Set(parts.map(p => p.boardId)).size > 1) return out;
  const lands = new Map<string, Pad[]>();
  const key = (id: string, number: string) => JSON.stringify([id, number.trim()]);
  for (const pad of pads) {
    if (!pad.designator || !pad.pinNumber?.trim()) continue;
    const id = key(ref(pad), pad.pinNumber);
    if (!lands.has(id)) lands.set(id, []);
    lands.get(id)!.push(pad);
  }
  for (const p of parts) {
    if (p.issues.some(i => !i.startsWith('UNKNOWN 焊盘网络冲突 '))) continue;
    for (const e of p.endpoints) {
      if (e.noConnect || !e.node || !e.net || !e.number) continue;
      const found = lands.get(key(ref(p),e.number));
      if (!found?.length) continue;
      const {net,pcbDesignator} = found[0];
      if (!net || (aliases.get(net) ?? net) !== e.net ||
          found.some(x => x.net !== net || x.pcbDesignator !== pcbDesignator ||
            (x.uniqueId && p.uniqueId && x.uniqueId !== p.uniqueId))) continue;
      out[p.id + '.' + e.number] = {net, ...(pcbDesignator ? {pcbDesignator} : {})};
    }
  }
  return out;
}

function emptyPadEvidence(parts: GraphPart[], pads: readonly Pad[], ref: ReturnType<typeof physicalRefs>) {
  if (!pads.length) return [];
  const pins = new Map<string, Endpoint[]>();
  for (const part of parts) for (const pin of part.endpoints) {
    const key = JSON.stringify([ref(part), pin.number]);
    if (!pins.has(key)) pins.set(key, []);
    pins.get(key)!.push(pin);
  }
  return pads.flatMap((pad, padIndex) => {
    if (pad.net?.trim()) return [];
    const matches = pins.get(JSON.stringify([ref(pad), pad.pinNumber?.trim()]));
    const pin = pad.designator && pad.pinNumber?.trim() && matches?.length === 1 ? matches[0] : undefined;
    const reason: 'MAPPING_MISSING_OR_AMBIGUOUS' | 'SCHEMATIC_NC' | 'PCB_EMPTY' = !pin ? 'MAPPING_MISSING_OR_AMBIGUOUS'
      : pin.noConnect && !pin.node ? 'SCHEMATIC_NC' : 'PCB_EMPTY';
    return [{ padIndex, ...pad, reason, schematicPin: pin?.name, schematicNet: pin?.net,
      noConnect: pin?.noConnect }];
  });
}

export function buildUniversalGraph(input: GraphSource[], pads: readonly Pad[] = [], scope: {
  schDocumentState?: string; uncertainPinKeys?: string[]; uncertainDesignators?: string[];
} = {}): UniversalGraph {
  const uncertain = new Set(scope.uncertainPinKeys?.map(k => k.trim().toUpperCase()));
  const uncertainParts = new Set(scope.uncertainDesignators?.map(k => k.trim().toUpperCase()));
  const physicalRef = physicalRefs(input);
  const units = new Map<string, GraphSource[]>(),
    netMap = new Map<string, GraphNet>();
  for (const [i, p] of input.entries()) {
    const ref = physicalRef(p) || '?' + (p.uniqueId ?? i);
    const id = p.boardId ? JSON.stringify([p.boardId, ref]) : ref;
    if (!units.has(id)) units.set(id, []);
    units.get(id)!.push(p);
  }
  const aliases = generatedAliases(input, pads, physicalRef);
  const padRefs = new Set<string>();
  const padNets = new Map<string, Set<string>>();
  for (const pad of pads) {
    padRefs.add(pad.designator);
    if (!pad.pinNumber || !pad.net?.trim()) continue;
    const key = JSON.stringify([physicalRef(pad), pad.pinNumber.trim()]);
    if (!padNets.has(key)) padNets.set(key, new Set());
    padNets.get(key)!.add(aliases.get(pad.net) ?? pad.net);
  }
  const parts: GraphPart[] = [];
  for (const [id, group] of units) {
    const p = group[0],
      issues: string[] = [], inputConflicts: string[] = [], pinReviews: string[] = [],
      byNumber = new Map<string, Endpoint>();
    const endpoints: Endpoint[] = [];
    for (const key of ['footprint', 'libraryFootprint'] as const)
      if (unique(group.map(u => u[key]?.trim() ?? '')).length > 1) issues.push('UNKNOWN 多单元封装冲突');
    for (const u of group) {
      const ref = u.designator.trim().toUpperCase();
      if ('identityConflict' in u && typeof u.identityConflict === 'string') inputConflicts.push('UNKNOWN ' + u.identityConflict);
      if (scope.schDocumentState === 'unknown') inputConflicts.push('UNKNOWN 原理图文档状态不确定');
      if (uncertainParts.has(ref) && !u.uncertainPinsOnly) inputConflicts.push('UNKNOWN 原理图实例不确定 ' + ref);
      const kind = ref.match(/^([RCL])(?:\d|_)/)?.[1];
      const desc = [u.description, u.partClass, u.displayName].join(' ');
      if (kind && u.pins?.length === 2 && (/二极管|三极管|\b(?:diode|transistor|mosfet|led)\b/i.test(desc) ||
          (kind !== 'R' && /电阻|\bresistor\b/i.test(desc)) ||
          (kind !== 'C' && /电容|\bcapacitor\b/i.test(desc)) ||
          (kind !== 'L' && /电感|\binductor\b/i.test(desc))))
        inputConflicts.push('UNKNOWN 位号与器件类型冲突 ' + ref);
      const seenNumbers = new Set<string>();
      if (u.partNumber !== p.partNumber || u.value !== p.value || isPopulated(u) !== isPopulated(p))
        issues.push('多单元属性冲突');
      for (const pin of u.pins ?? []) {
        const r = role(pin.name ?? '');
        const key = pin.netId || pin.net;
        const node =
          !key?.trim() || pin.noConnect
            ? ''
            : p.boardId || pin.scope || pin.netId
              ? JSON.stringify([p.boardId, pin.scope, pin.netId, key])
              : key;
        const number = pin.number?.trim() ?? '';
        if (uncertain.has(ref + '.' + number.toUpperCase())) inputConflicts.push('UNKNOWN 原理图引脚不确定 ' + ref + '.' + number);
        if (!pin.noConnect && /^(NC|N\/C)$/.test(r) && node) pinReviews.push('UNKNOWN NC 名称脚已接网，需核对手册 ' + number + ' ' + key);
        const old = byNumber.get(number);
        if (!number) issues.push('缺少物理脚号');
        const mapped = padNets.get(JSON.stringify([physicalRef(p), number]));
        if (pin.noConnect && key?.trim() && !/^N\/?C$/i.test(key)) inputConflicts.push('UNKNOWN 显式 NC 与原理图网络冲突 ' + number);
        if (!mapped && node && physicalRef(p) !== p.designator && padRefs.has(p.designator))
          issues.push('UNKNOWN 重位号缺少实例焊盘映射 ' + number);
        if (mapped && (mapped.size !== 1 || !mapped.has(pin.net) || !node))
          issues.push('UNKNOWN 焊盘网络冲突 ' + number);
        const repeated = seenNumbers.has(number);
        seenNumbers.add(number);
        if (old) {
          if (!repeated && old.node === node && old.role === r && old.net === pin.net) continue;
          issues.push('UNKNOWN 重复物理脚 ' + number);
        }
        const ep = {
          ...pin,
          number,
          ref: id,
          node,
          role: r,
          evidence: pin.name || 'UNKNOWN',
          confidence: r ? 0.8 : 0,
        };
        byNumber.set(number, ep);
        endpoints.push(ep);
      }
    }
    if (group.length > 1 && group.every((u) => u.pins?.length === endpoints.length)) issues.push('位号重复');
    if (!endpoints.length) issues.push('无引脚');
    if (/输出类型[:：]固定/.test(p.description ?? '') && /1117/i.test(p.partNumber ?? '')) {
      for (const ep of endpoints) if (ep.role === 'ADJ/GND' && isGroundNet(ep.net)) ep.role = 'GND';
    }
    // Existing converter models expect a common GND role only when the
    // schematic explicitly ties analogue and power returns to the same node.
    const powerReturns = new Set(endpoints.filter(e => e.role === 'PGND' && e.node).map(e => e.node));
    const sharedReturns = new Set(endpoints.filter(e => e.role === 'AGND' && powerReturns.has(e.node)).map(e => e.node));
    for (const ep of endpoints)
      if ((ep.role === 'AGND' || ep.role === 'PGND') && sharedReturns.has(ep.node)) ep.role = 'GND';
    const pins = endpoints.map((e) => ({ ...e, net: e.node }));
    issues.push(...inputConflicts);
    const fitted = !issues.length && isPopulated(p);
    const connectedPins = pins.filter((e) => !e.noConnect && (e.role !== 'NC' || !!e.node));
    const physical = identify({ ...p, pins: connectedPins });
    // Preserve NC pads for mapping, but never put them in a passive branch.
    const branch = ['R', 'C', 'L', 'Boundary'].includes(physical.kind) ? connectedPins : pins;
    const part = {
      ...p,
      ...physical,
      id,
      pins,
      endpoints,
      units: group,
      nodes: branch.map((e) => e.node),
      fitted,
      issues: unique(issues),
      ...(pinReviews.length ? { pinReviews: unique(pinReviews) } : {}),
      ...(inputConflicts.length ? { inputConflicts: unique(inputConflicts) } : {}),
    };
    parts.push(part);
    for (const ep of endpoints) {
      if (!ep.node) continue;
      let n = netMap.get(ep.node);
      if (!n) {
        n = {
          id: ep.node,
          name: ep.net,
          scope: ep.scope,
          boardId: p.boardId,
          ground: false,
          members: [],
          pins: [],
          sources: [],
          loads: [],
        };
        netMap.set(ep.node, n);
      }
      n.pins.push(ep);
      if (!fitted) continue;
      if (n.members.at(-1) !== id) n.members.push(id);
      if ((ep.role !== '0' && groundPin.test(ep.role)) || /^(ISOGND|GNDISO|GNDS)$/.test(ep.role) || isGroundNet(ep.net)) n.ground = true;
      if (ep.role === 'VIN') n.loads.push(id);
      if (ep.role === 'OUT') n.sources.push(id);
    }
  }
  const nets = [...netMap.values()],
    modules: GraphModule[] = [];
  const index = new Map(parts.map((p) => [p.id, p]));
  const at = (node: string, kind?: string) =>
    (netMap.get(node)?.members ?? []).map((id) => index.get(id)!).filter((p) => !kind || p.kind === kind);
  const isG = (node: string) => !!netMap.get(node)?.ground;
  const other = (p: GraphPart, node: string) => p.nodes.find((n) => n !== node) ?? '';
  const between = (node: string, b: string, k: string) =>
    !node || !b || node === b ? [] : at(node, k).filter((p) => p.nodes.includes(b));
  let nextModule = 0;
  function add(
    type: string,
    ps: GraphPart[],
    inputs: string[],
    outputs: string[],
    ground: string | undefined,
    why: string,
    parameters: Record<string, number> = {},
    missing: string[] = [],
    passive = false,
    controls: string[] = [],
  ) {
    const refs = unique(ps.map((p) => p.id));
    const absent = passive ? ps.filter((p) => !p.si).map((p) => p.id + ' 标称值未知或零值') : [];
    if (ground && netMap.get(ground)?.loads.length) absent.push('参考网连接电源输入，需核实短路或未用电源域');
    if (!ground) absent.push('参考地未知');
    const gaps = unique([...missing, ...absent]);
    const mod: GraphModule = {
      id: 'm' + nextModule++,
      type,
      refs,
      inputs: unique(inputs),
      outputs: unique(outputs),
      ground,
      nets: unique(ps.flatMap((p) => p.nodes)),
      confidence: gaps.length ? 0.55 : passive ? 0.95 : 0.75,
      evidence: [why],
      parameters,
      missing: gaps,
      simulatable: passive && !gaps.length,
      controls: unique(controls),
      dependencies: [],
      shared: [],
      feedback: false,
    };
    modules.push(mod);
    return mod;
  }

  const active = parts.filter((p) => p.fitted);
  const shunts = new Map<string, Map<string, GraphPart[]>>();
  for (const p of active) {
    if (
      !['R', 'C', 'L', 'Boundary'].includes(p.kind) ||
      !p.nodes.every(Boolean) ||
      new Set(p.nodes).size !== 2
    )
      continue;
    const g = p.nodes.find(isG),
      a = p.nodes.find((n) => !isG(n));
    if (p.si === 0 || p.kind === 'Boundary') {
      const dcr = /(?:直流电阻(?:\(DCR\))?|\bDCR)\s*[:：=]\s*(\d+(?:\.\d+)?)\s*(m|µ|u)?(?:Ω|ohms?)/i.exec(
        p.description ?? '',
      );
      const bead = p.partNumber === 'BLM21PG221SN1D' && /^murata/i.test(p.manufacturer ?? '');
      const ohms = bead ? 0.045 : dcr && Number(dcr[1]) * (dcr[2] ? (dcr[2] === 'm' ? 1e-3 : 1e-6) : 1);
      add(
        'Boundary',
        [p],
        p.nodes,
        [],
        g,
        '零欧、磁珠或网络连接器保留为边界',
        ohms && Number.isFinite(ohms) && p.kind === 'Boundary' ? { dcrOhm: ohms, ...(bead ? {maxDcr:1} : {}) } : {},
      );
    } else if (g && a) {
      if (!shunts.has(a)) shunts.set(a, new Map());
      const map = shunts.get(a)!;
      if (!map.has(g)) map.set(g, []);
      map.get(g)!.push(p);
    }
  }
  function sumC(cs: GraphPart[]) {
    return cs.length && cs.every((c) => c.si) ? cs.reduce((s, c) => s + c.si!, 0) : undefined;
  }
  // A pull-up on a digital pin with bypass capacitors on its supply is not
  // evidence for an analogue low-pass driven back through the digital pin.
  const signalPorts = new Map<string, Endpoint>(),
    powerPorts = new Set<string>();
  for (const device of active)
    for (const e of device.endpoints) {
      if (/^(SDA|SCL|ALERT#?|PG|RESET|EN|BOOT|INT#?)\d*$/.test(e.role)) signalPorts.set(e.node, e);
      if (/^(VIN|VS\+|V\+|VCCA|VCCB)$/.test(e.role)) powerPorts.add(e.node);
    }
  const pulls = new Set<GraphPart>();
  for (const r of active) {
    if (r.kind !== 'R' || r.si === 0 || !r.nodes.every(Boolean)) continue;
    for (const signal of r.nodes) {
      const rail = other(r, signal);
      if (!rail || isG(rail) || isG(signal)) continue;
      const port = signalPorts.get(signal);
      if (!port || !powerPorts.has(rail)) continue;
      const gs = unique((index.get(port.ref)?.nodes ?? []).filter(isG));
      add(
        'Pull-up',
        [r],
        [rail],
        [signal],
        gs.length === 1 ? gs[0] : undefined,
        '信号端 ' + port.role + ' 经电阻至电源端',
        r.si ? { R: r.si } : {},
        ['缺少端口漏电流、阈值和总线电容'],
      );
      pulls.add(r);
      break;
    }
  }
  for (const [out, groups] of shunts)
    for (const [g, ps] of groups) {
      const cs = ps.filter((p) => p.kind === 'C'),
        rs = ps.filter((p) => p.kind === 'R');
      const c = sumC(cs);
      if (cs.length)
        add('Decoupling', cs, [out], [out], g, '对参考网并联电容，独立端口测试', c ? { C: c } : {}, [], true);
      for (const p of at(out)) {
        const a = other(p, out);
        if (!a || isG(a) || p.si === 0 || pulls.has(p)) continue;
        if (p.kind === 'R') {
          if (cs.length)
            add(
              'RC-low',
              [p, ...cs],
              [a],
              [out],
              g,
              '串联电阻、并联电容',
              p.si && c ? { C: c, R: p.si, fc: 1 / (2 * Math.PI * p.si * c) } : {},
              [],
              true,
            );
          if (rs.length === 1) {
            const r = rs[0].si;
            add(
              'Divider',
              [p, ...rs],
              [a],
              [out],
              g,
              '电阻公共节点经下臂接参考网',
              p.si && r ? { ratio: r / (r + p.si) } : {},
              [],
              true,
            );
          }
        }
        if (p.kind === 'C' && rs.length === 1) {
          const r = rs[0].si;
          add(
            'RC-high',
            [p, ...rs],
            [a],
            [out],
            g,
            '串联电容、并联电阻',
            r && p.si ? { R: r, C: p.si, fc: 1 / (2 * Math.PI * r * p.si) } : {},
            [],
            true,
          );
        }
        if (p.kind === 'L' && cs.length) {
          const cin = between(a, g, 'C');
          const params: Record<string, number> =
            p.si && c ? { L: p.si, C: c, f0: 1 / (2 * Math.PI * Math.sqrt(p.si * c)) } : {};
          add(
            cin.length ? 'Pi' : 'LC',
            [...cin, p, ...cs],
            [a],
            [out],
            g,
            '串联电感、输出端旁路电容',
            params,
            [],
            true,
          );
          const r = at(a, 'R').filter(
            (t) => other(t, a) && !isG(other(t, a)) && other(t, a) !== out && t.si !== 0,
          );
          if (r.length === 1)
            add(
              'RLC',
              [...r, p, ...cs],
              [other(r[0], a)],
              [out],
              g,
              '串联 R、L 后接对地电容',
              params,
              [],
              true,
            );
        }
      }
    }

  for (const p of active) {
    if (['R', 'C', 'L', 'Boundary'].includes(p.kind)) continue;
    const profile = deviceProfile(p),
      family = powerFamily(p.partNumber ?? '');
    const pins = p.endpoints,
      info = [p.partClass, p.displayName, p.description, p.partNumber, p.value].join(' ');
    const matches = (re: RegExp) => unique(pins.filter((e) => re.test(e.role)).map((e) => e.node));
    const one = (re: RegExp) => {
      const ns = matches(re);
      return ns.length === 1 ? ns[0] : '';
    };
    const vin = one(/^(VIN|IN)$/),
      vo = one(/^OUT$/),
      sw =
        one(/^SW$/) ||
        (one(/^FB$/) && vo && vin && between(vin, one(/^L$/), 'L').length === 1 ? one(/^L$/) : ''),
      fb = one(/^FB$/);
    const controls = matches(/^(EN|RESET|VSET(?:\/MODE)?|FB|VOS|BOOT\d*)$/);
    const grounds = unique(p.nodes.filter(isG));
    const g = grounds.length === 1 ? grounds[0] : undefined;
    const missing = pins.filter((e) => e.role === 'EN' && !e.node).map(() => p.id + ' EN 悬空');
    if (vin && isG(vin)) missing.push(p.id + ' 输入与地同网');
    function block(
      type: string,
      inputs: string[],
      outputs: string[],
      reason: string,
      related: GraphPart[] = [],
      gaps: string[] = [],
      params: Record<string, number> = {},
    ) {
      if (p.kind === 'Unknown') p.kind = type;
      return add(
        type,
        [p, ...related],
        inputs,
        outputs,
        g,
        reason,
        params,
        [...missing, ...gaps, '需验证有源器件模型及负载'],
        false,
        controls,
      );
    }
    const pos = one(/^(IN\+|VIN\+|\+|INP|\+IN)$/),
      neg = one(/^(IN-|VIN-|-|INN|-IN)$/);
    const secondary = one(/^(GNDiso|ISOGND|GNDS|SGND2|GND2|VOUT-)$/i);
    const primary = one(/^(GND|GND1|VIN-)$/);
    const dataIn = one(/^\d*DIN$/);
    const dataOut = pins.filter((e) => /^\d*DOUT$/.test(e.role));
    const phases = matches(/^SW$/);
    if (!phases.length && one(/^L1$/) && one(/^L2$/) && fb) phases.push(one(/^L1$/), one(/^L2$/));
    const links = phases.length === 2 ? between(phases[0], phases[1], 'L') : [];
    const mains = pins.filter((e) => /^(L|N|AC)$/.test(e.role));
    const dc = one(/^(\+VO|\+)$/),
      ret = one(/^(-VO|-)$/);
    // Split independent numbered channels only when each phase has a
    // matching input, feedback pin and separate output choke.
    const numbered = phases.flatMap((phase) => {
      const names = unique(
        pins.filter((e) => e.node === phase && e.role === 'SW').map((e) => pinName(e.name ?? '')),
      );
      const suffix = names.length === 1 && /^(?:LX|SW|PH)([1-9]\d?)$/.exec(names[0]);
      if (!suffix) return [];
      const port = (role: string) => {
        const ns = unique(pins.filter((e) => pinName(e.name ?? '') === role + suffix[1]).map((e) => e.node));
        return ns.length === 1 ? ns[0] : '';
      };
      const input = port('VIN'),
        feedback = port('FB'),
        enable = port('EN');
      const inductors = at(phase, 'L');
      const coil = inductors[0];
      if (!input || !feedback || inductors.length !== 1 || !coil.si || !g) return [];
      const output = other(coil, phase);
      if (!output || new Set([input, phase, output, g]).size !== 4 || isG(output) || isG(input)) return [];
      return [{ input, feedback, enable, output, coil, channel: Number(suffix[1]) }];
    });
    if (
      phases.length > 1 &&
      numbered.length === phases.length &&
      new Set(numbered.map((s) => s.channel)).size === phases.length &&
      new Set(numbered.map((s) => s.output)).size === phases.length &&
      g
    ) {
      for (const { input, feedback, enable, output, coil, channel } of numbered) {
        const cin = between(input, g, 'C'),
          cout = between(output, g, 'C');
        const lower = between(feedback, g, 'R'),
          upper = between(output, feedback, 'R');
        const mod = block(
          'Buck',
          [input],
          [output],
          '独立开关、反馈与电感通道 ' + channel,
          [coil, ...cin, ...cout, ...upper, ...lower, ...between(output, feedback, 'C')],
          lower.length === 1 && upper.length === 1 ? [] : ['反馈分压未闭合或存在歧义，不能推断输出'],
          { channel, L: coil.si!, Cin: sumC(cin) ?? 0, Cout: sumC(cout) ?? 0 },
        );
        mod.controls = unique([enable, feedback]);
      }
    } else if (
      mains.length === 2 &&
      dc &&
      ret &&
      new Set([dc, ret, ...mains.map((e) => e.node)]).size === 4 &&
      (mains.every((e) => e.role === 'AC') || mains.map(e => e.role).sort().join(',') === 'L,N')
    ) {
      block(
        'AC-DC port',
        mains.map((e) => e.node),
        [dc, ret],
        '输入交流端与独立直流极性端，仅分析输出负载',
        between(dc, ret, 'C'),
        [...(mains.some(e => !e.node) ? ['交流端缺网或冲突，禁止推断一次侧'] : []), '转换、隔离和安规未知'],
      );
    } else if (vin && vo && g && links.length === 1 && fb && new Set([vin, vo, g, ...phases]).size === 5) {
      block('Buck-Boost', [vin], [vo], '电感位于两个独立开关节点之间，具有输入、输出及反馈端', [
        ...links,
        ...between(vo, g, 'C'),
        ...between(vin, g, 'C'),
        ...between(vo, fb, 'R'),
        ...between(fb, g, 'R'),
      ]);
    } else if (
      vin &&
      vo &&
      g &&
      dataIn &&
      dataOut.length === 1 &&
      pins.some((e) => e.role === 'IN') &&
      pins.some((e) => /^\d*VCC$/.test(e.role)) &&
      new Set([vin, vo, g, dataIn, dataOut[0].node]).size === 5
    ) {
      block(
        'Digital chain',
        [dataIn],
        dataOut[0].node ? [dataOut[0].node] : [],
        '独立 DIN/DOUT 和 IN/OUT 两组端口，触点与供电角色待核',
        [],
        ['缺少串行时序与独立触点模型'],
      );
    } else if (vin && vo && primary && secondary && primary !== secondary && /isolated|隔离/i.test(info)) {
      block(
        'Isolated supply',
        [vin, primary],
        [vo, secondary],
        '独立回流端口与隔离器件属性，保留两侧参考网',
        [...between(vin, primary, 'C'), ...between(vo, secondary, 'C')],
        ['隔离耐压和耦合参数未知'],
      );
    } else if (vin && (sw || pins.some((e) => e.role === 'SW'))) {
      const ls = at(sw, 'L').filter((l) => other(l, sw));
      const boost = ls.some((l) => l.nodes.includes(vin));
      const l = ls.length === 1 ? ls[0] : undefined;
      const rectifier = at(sw).filter(
        (d) =>
          d.nodes.length === 2 &&
          d.endpoints.some((e) => /^A(NODE)?$/.test(e.role) && e.node === sw) &&
          d.endpoints.some(
            (e) =>
              /^(K|CATHODE)$/.test(e.role) || (e.role === 'C' && /二极管|diode/i.test(d.description ?? '')),
          ),
      );
      // Number-only package pins cannot establish diode polarity. A unique
      // SW-to-output diode, divider and output cap can locate the rail for
      // an averaged test, never for a claim that the diode is oriented correctly.
      const uncertain =
        boost && fb && g && !vo && !rectifier.length
          ? at(sw).filter((t) => {
              if (
                t.nodes.length !== 2 ||
                !/二极管|diode|schottky/i.test([t.description, t.displayName, t.partClass].join(' ')) ||
                t.endpoints.some((e) => /^(A|ANODE|K|CATHODE)$/.test(e.role))
              )
                return false;
              const n = other(t, sw);
              return (
                n &&
                n !== vin &&
                !isG(n) &&
                between(n, fb, 'R').length === 1 &&
                between(fb, g, 'R').length === 1 &&
                between(n, g, 'C').length > 0
              );
            })
          : [];
      const out = boost
        ? vo ||
          (rectifier.length === 1
            ? other(rectifier[0], sw)
            : uncertain.length === 1
              ? other(uncertain[0], sw)
              : '')
        : l
          ? other(l, sw)
          : '';
      const cin = between(vin, g ?? '', 'C'),
        cout = between(out, g ?? '', 'C');
      const top = between(out, fb, 'R'),
        bottom = between(fb, g ?? '', 'R');
      const params: Record<string, number> = {};
      if (l?.si) params.L = l.si;
      if (sumC(cin)) params.Cin = sumC(cin)!;
      if (sumC(cout)) params.Cout = sumC(cout)!;
      if (top.length === 1 && bottom.length === 1 && top[0].si && bottom[0].si)
        params.ratio = bottom[0].si / (top[0].si + bottom[0].si);
      const gaps: string[] = [];
      const selector = one(/^VSET\/MODE$/);
      const setting = selector ? at(selector).filter((t) => t !== p) : [];
      const fixed = !boost && fixedCodeVoltage(p, out, g, setting);
      // A family match alone cannot establish a reference voltage for every suffix.
      const explicit =
        profile &&
        (profile.exactPartNumbers?.includes(p.partNumber!) ||
          (!!p.lcscId && profile.lcscIds?.includes(p.lcscId)));
      const refV =
        /^TPS61023DRL[RT]$/i.test(p.partNumber ?? '') && boost
          ? 0.595
          : /^LT8641EUDC#TRPBF$/i.test(p.partNumber ?? '') && !boost
            ? 0.8
            : undefined;
      if (
        refV &&
        params.ratio &&
        at(fb).every(
          (q) => q === p || top.includes(q) || bottom.includes(q) || between(out, fb, 'C').includes(q),
        )
      ) {
        params.Vref = refV;
        params.Vout = refV / params.ratio;
        params.minInput = boost ? 1.8 : 4;
        params.maxInput = boost ? 5.5 : 65;
      } else if (
        /^TPS61240YFF[RT]$/i.test(p.partNumber ?? '') &&
        boost &&
        vo === fb &&
        vo &&
        ['VIN', 'GND', 'L', 'OUT', 'EN', 'FB'].every((role, i) =>
          pins.some((e) => e.number === ['A1', 'A2', 'B1', 'B2', 'C1', 'C2'][i] && e.role === role),
        )
      ) {
        Object.assign(params, { Vout: 5, minInput: 2.3, maxInput: 5.5 });
      } else if (fixed) {
        params.Vout = fixed;
        params.Rset = setting[0].si!;
        gaps.push('VSET 上电采样时的寄生及外部漏电待核实');
      } else if (
        explicit &&
        profile.fbVrefV &&
        params.ratio &&
        at(fb).every(
          (t) => t === p || top.includes(t) || bottom.includes(t) || between(out, fb, 'C').includes(t),
        )
      ) {
        params.Vref = profile.fbVrefV;
        params.Vout = profile.fbVrefV / params.ratio;
      } else gaps.push('输出设定与基准电压待核实');
      if (uncertain.length === 1) gaps.push('经 SW、反馈分压和电容定位输出，二极管极性 UNKNOWN，限平均模型');
      const swPins = pins.filter(e => e.role === 'SW' || (sw && e.role === 'L' && e.node === sw));
      const switches = unique(swPins.map(e => e.node));
      const inductors = [...new Set(switches.flatMap(n => at(n, 'L')))];
      const possibleOutputs = out ? [out] : unique([
        ...matches(/^OUT$/), ...inductors.flatMap(t => t.nodes.filter(n => !switches.includes(n) && n !== vin)),
      ]);
      const step = (eps: Endpoint[], reason: string, result?: RegulatorStep['result']): RegulatorStep => ({
        result: result ?? (reason ? 'UNKNOWN' : 'MATCHED'),
        reason,
        candidates: eps.map(e => ({ ref: e.ref, pin: e.number ?? '', net: e.net, node: e.node })),
      });
      const ends = (ps: GraphPart[]) => ps.flatMap(t => t.endpoints);
      const caps = (nodes: string[], matched: GraphPart[], resolved = true) =>
        step([...pins.filter(e => nodes.includes(e.node)), ...ends([...new Set(nodes.flatMap(n => at(n, 'C')))])],
          !resolved || !nodes.length ? '端口网络未知' : !g ? '参考地未知' :
          nodes.length > 1 ? '候选网络不唯一' : !matched.length ? '未匹配端口至参考地的电容' : '');
      const outputPins = out ? netMap.get(out)?.pins ?? [] : [
        ...pins.filter(e => e.role === 'OUT'),
        ...ends(inductors).filter(e => !switches.includes(e.node) && e.node !== vin),
      ];
      const isolated = out && !isG(out) && netMap.get(out)?.pins.length === 1;
      const trace: NonNullable<GraphModule['regulatorTrace']> = {
        sw: step(swPins, sw ? '' : switches.length > 1 ? '多个 SW 网络，拓扑未匹配' : '无可用 SW 网络'),
        inductor: step(ends(inductors), !sw ? 'SW 未唯一定位' : !l ? '未匹配唯一双端电感' : ''),
        feedback: step([...pins.filter(e => e.role === 'FB'), ...ends([...top, ...bottom])],
          !fb ? '未匹配唯一 FB 网络' : !params.ratio && fb !== out ? '未匹配反馈分压' : ''),
        inputCap: caps([vin], cin),
        outputCap: caps(possibleOutputs, cout, !!out),
        output: !out ? step(outputPins, '输出网络未知，无法判断通断')
          : isG(out) ? step(outputPins, '输出与地同网', 'SHORT_TO_GROUND')
          : isolated ? step(outputPins, '输出网仅一个端点，图内断开', 'OPEN') : step(outputPins, ''),
      };
      const labels = { sw: 'SW', inductor: '电感', feedback: 'FB', inputCap: '输入电容', outputCap: '输出电容', output: '输出' };
      for (const key of Object.keys(trace) as (keyof typeof trace)[])
        if (trace[key].reason && (key !== 'feedback' || !params.Vout)) gaps.push(labels[key] + ' ' + trace[key].reason);
      const regulator = block(
        !l ? 'Switching regulator' : boost ? 'Boost' : 'Buck',
        [vin],
        [out, ...matches(/^PG$/)],
        (fixed ? 'TI SLUSDN8 表 8-2 · VSET/MODE 电阻编码 · ' : '') +
          (boost ? 'VIN 经电感至 SW' : 'VIN、SW 与输出电感连接检查') +
          (params.Vref ? ' · ' + (profile?.profileId ?? p.partNumber) + ' Vout=Vref/ratio' : ''),
        [
          ...ls,
          ...cin,
          ...cout,
          ...top,
          ...bottom,
          ...between(out, fb, 'C'),
          ...between(sw, one(/^(BST|BOOT)$/), 'C'),
          ...rectifier,
          ...uncertain,
          ...setting,
        ],
        gaps,
        params,
      );
      regulator.regulatorTrace = trace;
    } else if (vin && vo && !g && /^(HT7333|HR1117V-3\.3)$/i.test(p.partNumber ?? '')) {
      block('VIN-OUT', [vin], [vo], '输入输出可定位，缺少唯一参考地');
    } else if (vin && vo && g && !(pos && neg)) {
      const type =
        /理想二极管|ideal diode/i.test(info) && one(/^CE#?$/)
          ? 'Ideal diode'
          : family?.kind === 'LDO' ||
              profile?.linearRegulator ||
              profile?.deviceModel === 'ldo' ||
              profile?.profileId.endsWith('-LDO') ||
              /LDO|低压差|线性稳压器|linear regulator/i.test(info) ||
              (!sw &&
                !fb &&
                /PSRR/i.test(info) &&
                /输出类型[:：]固定|output type:\s*fixed/i.test(info) &&
                /输出电压[:：]\s*[\d.]+V|output voltage:\s*[\d.]+V/i.test(info))
            ? 'LDO'
            : /load switch|负载开关/i.test(info) || (/^PW1515$/i.test(p.partNumber ?? '') && !!one(/^IADJ$/))
              ? 'Load switch'
              : 'VIN-OUT';
      const supplyModule = block(
        type,
        [vin],
        [vo, ...matches(/^PG$/)],
        '单输入、单输出与参考端，内部结构须核实 ' + (profile?.profileId ?? ''),
        [...between(vin, g, 'C'), ...between(vo, g, 'C'), ...between(vo, fb, 'R'), ...between(fb, g, 'R')],
      );
      const fixedOutput = /输出类型[:：]固定.*?输出电压[:：]([\d.]+)V/.exec(p.description ?? '');
      if (type === 'LDO' && fixedOutput && /^AMS1117/i.test(p.partNumber ?? '') && Number(fixedOutput[1]) > 0)
        supplyModule.parameters.Vout = Number(fixedOutput[1]);
      if (type === 'LDO' && /^LT1117IST-(3\.3|5)#PBF$/i.test(p.partNumber ?? '') && one(/^TAB$/) === vo)
        supplyModule.parameters.Vout = Number(p.partNumber!.split('-')[1].split('#')[0]);
      if (family?.kind === 'LDO') {
        qualifyLdo(p, supplyModule);
        supplyModule.evidence.push(family.source);
        if (
          /^ME6217C33M5G$/i.test(p.partNumber ?? '') &&
          pins.length === 5 &&
          ['VIN', 'GND', 'CE', 'NC', 'OUT'].every(
            (name, i) => pins.find((e) => e.number === String(i + 1))?.role === name,
          )
        )
          Object.assign(supplyModule.parameters, { Vout: 3.3, maxA: 0.8 });
        const pinout = ['IN', 'GND', 'EN', 'NC', 'OUT'].every(
          (name, i) => pins.find((e) => e.number === String(i + 1))?.role === name,
        );
        const volts = Number(/输出电压[:：]\s*(\d+(?:\.\d+)?)V(?:;|$)/.exec(p.description ?? '')?.[1]);
        if (
          pinout &&
          pins.length === 5 &&
          /DBV[RT]$/i.test(p.partNumber ?? '') &&
          volts > 0 &&
          volts <= 5.5 &&
          /输出类型[:：]固定/.test(p.description ?? '')
        ) {
          Object.assign(supplyModule.parameters, { Vout: volts, maxA: family.maxA });
          supplyModule.evidence.push('固定电压来自原图器件属性，额定输出电流来自器件族档案');
        }
      }
    }
    if (pos && neg && pos !== neg && !(mains.length === 2 && dc && ret)) {
      const shunt = between(pos, neg, 'R'),
        nf = between(neg, vo, 'R'),
        pf = between(pos, vo, 'R');
      const ri = at(neg, 'R').filter((t) => !nf.includes(t) && !shunt.includes(t));
      // Follow both Kelvin legs. A single resistor between two arbitrary
      // inputs does not establish that a sense amplifier is present.
      const legs = at(pos, 'R').filter((t) => !shunt.includes(t));
      const hi = legs.length === 1 ? other(legs[0], pos) : '';
      const lo = ri.length === 1 ? other(ri[0], neg) : '';
      const bridge = between(hi, lo, 'R');
      const filtered =
        !!hi &&
        !!lo &&
        new Set([hi, lo, pos, neg]).size === 4 &&
        bridge.length === 1 &&
        !!bridge[0].si &&
        !!ri[0].si &&
        !!legs[0].si &&
        bridge[0].si < Math.min(ri[0].si, legs[0].si) &&
        !nf.length &&
        !pf.length;
      const differential = between(pos, neg, 'C');
      const type =
        filtered ||
        shunt.length ||
        (vo &&
          one(/^REF$/) &&
          !nf.length &&
          !pf.length &&
          /电流分流监控器|current[- ]sense amplifier/i.test(info)) ||
        (one(/^SDA$/) && one(/^SCL$/) && matches(/^(VIN|VBUS)$/).length)
          ? 'Current sense'
          : vo === neg
            ? 'Follower'
            : pf.length
              ? 'Schmitt'
              : nf.length
                ? ri.some((t) => t.nodes.includes(g ?? ''))
                  ? 'Non-inverting'
                  : at(pos, 'R').length >= 2
                    ? 'Differential'
                    : 'Inverting'
                : 'Comparator candidate';
      // Only a unique, fully wired negative feedback loop can be reduced
      // to an unsaturated linear test. Do not ground an unknown bias input.
      const inv = type === 'Inverting';
      const follower = type === 'Follower';
      const drive = inv && ri.length === 1 ? other(ri[0], neg) : pos;
      const feedbackOK = follower
        ? !nf.length && !ri.length
        : (inv || type === 'Non-inverting') &&
          nf.length === 1 &&
          ri.length === 1 &&
          !!nf[0].si &&
          !!ri[0].si &&
          (inv ? pos === g : other(ri[0], neg) === g);
      if (
        g &&
        one(/^GND$/) === g &&
        vo &&
        vin &&
        drive &&
        feedbackOK &&
        !missing.length &&
        new Set([vin, vo, g, drive, ...(follower ? [] : [neg])]).size === (follower ? 4 : 5) &&
        !isG(drive) &&
        !isG(vo) &&
        (!inv || !isG(neg)) &&
        !at(neg, 'C').length &&
        /op[ -]?amp|operational amplifier|运算放大器|运放/i.test(info) &&
        (inv || !at(pos, 'R').length) &&
        (follower || at(neg).every((t) => t === p || nf.includes(t) || ri.includes(t)))
      ) {
        const gain = follower ? 1 : ((inv ? -1 : 1) * nf[0].si!) / ri[0].si! + (inv ? 0 : 1);
        p.kind = type;
        const m = add(
          type,
          [p, ...nf, ...ri],
          [drive],
          [vo],
          g,
          '运放属性与闭环接线 · 仅理想线性小信号',
          { gain },
          [],
          false,
          [vin],
        );
        m.simulatable = true;
        m.parameters.openLoopAssumption = 1e6;
      } else if (type === 'Current sense' && (filtered || shunt.length === 1)) {
        const sense = filtered ? bridge[0] : shunt[0];
        const branch = filtered ? [sense, legs[0], ri[0], ...differential] : [sense, ...differential];
        const m = block(
          type,
          [filtered ? hi : pos, filtered ? lo : neg],
          [pos, neg],
          filtered ? '差分输入经两侧电阻接至同一分流支路' : '差分输入跨接电阻',
          branch,
        );
        if (branch.every((q) => q.si) && sense.si) {
          m.parameters.shuntOhm = sense.si;
          if (filtered && differential.length)
            m.parameters.fcHz =
              1 / (2 * Math.PI * (legs[0].si! + ri[0].si! + sense.si) * sumC(differential)!);
        }
      } else if (type === 'Comparator candidate' && !vo && pins.length === 2) {
        block('Polarized port', [pos, neg], [], '两端极性引脚，无独立输出', at(pos, 'R'));
      } else
        block(type, [pos, neg], [vo], '差分输入与反馈支路检查', [
          ...shunt,
          ...nf,
          ...pf,
          ...ri,
          ...at(pos, 'R'),
        ]);
    }
    const gate = one(/^(G|GATE|B|BASE)$/),
      source = one(/^(S|SOURCE|E|EMITTER)$/),
      drain = one(/^(D|DRAIN|C|COLLECTOR)$/);
    if (gate && source && drain && new Set([gate, source, drain]).size === 3) {
      const collectorLoads = at(drain, 'R').filter(
        (r) => r.si && other(r, drain) && !isG(other(r, drain)) && other(r, drain) !== gate,
      );
      const type =
        one(/^B(ASE)?$/) && /NPN/i.test(info) && isG(source) && collectorLoads.length
          ? 'NPN switch'
          : /PMOS|P-CH/i.test(info)
            ? 'PMOS'
            : /NMOS|N-CH/i.test(info)
              ? 'NMOS'
              : one(/^(B|BASE)$/)
                ? 'BJT'
                : 'MOS';
      block(type, [gate, source], [drain], isG(source) ? '低侧开关候选' : '高侧或浮地开关候选', [
        ...at(gate, 'R'),
        ...collectorLoads,
      ]);
    }
    if (gate && source && drain && new Set([gate, source, drain]).size < 3) {
      block(
        'Switch pin conflict',
        [gate, source],
        [drain],
        '控制极和功率端存在同网，请核实接法',
        [],
        ['引脚同网，禁止自动套用开关模型'],
      );
    }
    if (matches(/^VIN$/).length && g) {
      const clocks = matches(/^(XTAL[12]|XIN|XOUT|OSCIN|OSCOUT)$/);
      const reset = one(/^RESET$/);
      if (reset && clocks.length >= 2 && matches(/^(GPIO|P[A-Z]\d+|SWDIO|SWCLK)/).length)
        block('MCU peripherals', matches(/^VIN$/), [reset, ...clocks], '供电、时钟、复位与数字引脚共存', [
          ...at(reset, 'R'),
          ...at(reset, 'C'),
          ...clocks.flatMap((n) => at(n, 'C')),
        ]);
    }
    const a = one(/^(A|ANODE)$/),
      k = one(/^(K|CATHODE)$/);
    if (a && k) {
      const rs = [a, k].flatMap((n) => (isG(n) ? [] : at(n, 'R')));
      const roleEvidence =
        netMap.get(a)?.pins.filter((e) => e.ref !== p.id && index.get(e.ref)?.fitted) ?? [];
      const ac = roleEvidence.some((e) => /^(ACIN|AC|VAC|ACOUT|AC[12])$/.test(e.role));
      const supply = roleEvidence.some((e) => /^(BAT\+|VBAT|DCIN|VBUS|POWERIN)$/.test(pinName(e.name)));
      const series = !isG(a) && !isG(k) && a !== k && at(k).some((t) => t !== p);
      const purpose =
        series && ac && !supply
          ? 'Rectifier'
          : series && supply && !ac && powerPorts.has(k)
            ? 'Reverse protection'
            : 'Diode';
      block(
        /LED|发光/i.test(info) && rs.length ? 'LED limiter' : /TVS|ESD/i.test(info) ? 'ESD' : purpose,
        [a],
        [k],
        purpose === 'Rectifier'
          ? '交流源端口经阳极至负载'
          : purpose === 'Reverse protection'
            ? '直流输入经串联二极管至供电端，反接保护候选'
            : '阳极、阴极与串联电阻候选',
        rs,
      );
    }
    const buses: [string, RegExp, RegExp][] = [
      [
        one(/^SDO\/SA0$/) && one(/^CS$/) && !isG(one(/^CS$/)) && !powerPorts.has(one(/^CS$/))
          ? 'SPI mux'
          : 'I2C',
        /^SCL\d*$/,
        /^SDA\d*$/,
      ],
      [one(/^CANH$/) && one(/^CANL$/) ? 'CAN logic' : 'UART', /^TXD?\d*$/, /^RXD?\d*$/],
      ['SPI', /^MOSI\d*$/, /^MISO\d*$/],
      ['USB', /^(USB)?D(P|\+)$/, /^(USB)?D(M|-)$/],
      ['CAN', /^CANH$/, /^CANL$/],
      ['RS485', /^A$/, /^B$/],
      ['Crystal', /^(XIN|OSCIN|XTAL1)$/, /^(XOUT|OSCOUT|XTAL2)$/],
      ['Charger', /^(BAT|VBAT)$/, /^(PROG|CHG|ICHG|CHRG)$/],
    ];
    for (const [type, re1, re2] of buses) {
      const first = one(re1),
        second = type === 'Charger' ? one(/^PROG$/) || one(re2) : one(re2);
      if (!first || !second || first === second) continue;
      if (type === 'RS485' && !one(/^(DE|RO|DI)$/)) continue;
      const related = [first, second].flatMap((n) => at(n, type === 'Crystal' ? 'C' : 'R'));
      block(type, [first, second], [], '配对引脚 ' + re1.source + ' / ' + re2.source, related);
    }
    const busesIn = unique(pins.filter((e) => /^VBUS\d*$/.test(pinName(e.name ?? ''))).map((e) => e.node));
    if (
      family?.kind === 'Charger' &&
      vin &&
      g &&
      one(/^BAT$/) &&
      one(/^ISET$/) &&
      one(/^ILIM$/) &&
      !busesIn.length &&
      !matches(/^(PROG|CHG|ICHG|CHRG)$/).length
    )
      block('Charger', [vin], [one(/^BAT$/)], '电源管理器充电端口、限流与电池端 ' + family.source);
    if (one(/^BAT$/) && sw && busesIn.length && !one(/^(PROG|CHG|ICHG|CHRG)$/))
      block(
        family?.kind === 'Charger' ? 'Charger' : 'Battery power path',
        busesIn,
        [one(/^BAT$/)],
        '电池与总线端口、开关节点，充放电方向待核实 ' + (family?.source ?? ''),
        at(sw, 'L'),
      );
    const reset = one(/^RESET$/);
    if (reset) block('Reset', [reset], [], '复位引脚及外围 RC', [...at(reset, 'C'), ...at(reset, 'R')]);
  }
  enrichGraph({ parts, nets, modules, unclassified: [] });
  // Merging interfaces leaves holes in the id sequence. Preserve existing references.
  for (const m of modules) nextModule = Math.max(nextModule, Number(m.id.slice(1)) + 1);
  // Keep physical test contacts, mechanical markings and external ports distinct
  // from a validated load. A mounting pad may still be electrically connected.
  const owned = new Set(modules.flatMap((m) => m.refs));
  const families: [RegExp, string][] = [
    [/^ESP32-S3(?:F[HN]\d+|R\d+|FN\d+R\d+)?$/i, 'SoC'],
    [/^NodeMCU(?:[- ]?(?:32S?|ESP8266|ESP32)(?:Lua)?)?$/i, 'MCU module'],
    [/^FP7209(?:MR)?(?:-G1)?$/i, 'Switching controller'],
    [/^PY32F0\d{2}[A-Z]\d{2}[A-Z]\d(?:TR)?$/i, 'MCU'],
    [/^MBR2045(?:MFST1G|CT|FCT)?$/i, 'Schottky diode'],
    [/^(?:PESD\d+V\d+S1U[AB]|USBLC6-[24]SC6)$/i, 'ESD protection'],
    [/^ESP-PSRAM(?:16|32|64)H?$/i, 'PSRAM'],
    [/^SMD1206-\d{3}-\d{2}$/i, 'Resettable fuse'],
    [/^CA-C03$/i, 'Antenna'],
    [/^STW0L8PA$/i, 'LED'],
  ];
  const classified: [RegExp, string][] = [
    [/test[ _-]?point|测试点/i, 'Test point'],
    [/mark[ _-]?point|fiducial|基准点/i, 'Fiducial'],
    [/螺丝|螺柱|安装孔|mounting[ _-]?hole/i, 'Mounting hardware'],
    [/^焊盘(?: |$)|^solder[ _-]?pad/i, 'Contact pad'],
    [/连接器|插座|排针|排母|母座|针座|\bconnector\b|\b\d+x\d+P\b|type[ -]?c.*母/i, 'Connector'],
    [/\bTVS\b|TVS管|双向TVS|单向TVS/i, 'TVS'],
  ];
  for (const p of parts) {
    if (p.kind === 'Unknown') {
      const label = [p.displayName, p.footprint].join(' ');
      p.kind = families.find(([pattern]) => pattern.test(p.partNumber?.trim() ?? ''))?.[1] ??
        classified.find(([pattern]) => pattern.test(label))?.[1] ?? p.kind;
    }
  }
  // Only test a port when both terminals have real connectivity. The
  // differential fixture return is local and never marks a graph net as ground.
  for (const p of active) {
    if (
      owned.has(p.id) ||
      !['R', 'L', 'C'].includes(p.kind) ||
      !p.si ||
      p.nodes.length !== 2 ||
      new Set(p.nodes).size !== 2 ||
      !p.nodes.every((n) => n && (isG(n) || netMap.get(n)!.members.length > 1))
    )
      continue;
    const g = p.nodes.find(isG);
    const a = p.nodes.find((n) => !isG(n));
    if (
      !a ||
      !p.nodes.some((n) => !isG(n) && at(n).some((q) => !['R', 'C', 'L', 'Boundary'].includes(q.kind)))
    )
      continue;
    const b = other(p, a);
    const m = add('Passive port', [p], [a, b], [], g, '已连接两端口的标称差分阻抗，不推断外部驱动');
    if (!g) m.missing = ['浮置差分测量，不代表对地电压'];
  }
  // Follow a physical jumper/bead to real parallel loads on both sides.
  // Keep the original standalone boundary tests for comparison.
  for (const m of modules.filter((x) => x.type === 'Boundary')) {
    const link = index.get(m.refs[0])!;
    if ((link.si !== 0 && !m.parameters.dcrOhm) || link.nodes.some(isG) || link.nodes.length !== 2) continue;
    const loads = link.nodes.flatMap((n) =>
      at(n).filter((q) => ['R', 'C'].includes(q.kind) && q.si && isG(other(q, n))),
    );
    const grounds = unique(loads.flatMap((q) => q.nodes.filter(isG)));
    if (grounds.length !== 1 || netMap.get(grounds[0])!.loads.length) continue;
    const out = link.nodes.find((n) => loads.some((p) => p.nodes.includes(n)))!;
    const input = other(link, out);
    add(
      'Loaded link',
      [link, ...loads],
      [input],
      [out],
      grounds[0],
      '串联连接及两侧原图对地 RC，方向为测试假设',
      { dcrOhm: m.parameters.dcrOhm ?? 0 },
    );
  }
  augmentLogic({ parts, nets, modules, unclassified: [] });
  addChannelModels({ parts, nets, modules, unclassified: [] });
  augmentContacts({ parts, nets, modules, unclassified: [] });
  augmentContactLoops({ parts, nets, modules, unclassified: [] });
  augmentDiscretes({parts,nets,modules,unclassified:[]});
  augmentBridges({parts,nets,modules,unclassified:[]});
  augmentAccess({parts,nets,modules,unclassified:[]});
  augmentAmplifiers({parts,nets,modules,unclassified:[]});
  augmentRS485({parts,nets,modules,unclassified:[]});
  augmentCrystals({parts,nets,modules,unclassified:[]});
  augmentNand({parts,nets,modules,unclassified:[]});
  augmentDifferentialPorts({parts,nets,modules,unclassified:[]});
  augmentPixel({parts,nets,modules,unclassified:[]});
  augmentCell({parts,nets,modules,unclassified:[]});
  augmentProbe({parts,nets,modules,unclassified:[]});
  augmentSwitches({parts,nets,modules,unclassified:[]});
  augmentMic({parts,nets,modules,unclassified:[]});
  augmentTerminal({parts,nets,modules,unclassified:[]});
  augmentThermal({parts,nets,modules,unclassified:[]});
  augmentOpenPorts({parts,nets,modules,unclassified:[]});
  augmentLocalWire({parts,nets,modules,unclassified:[]});
  augmentPortLoads({parts,nets,modules,unclassified:[]});
  augmentExtra({parts,nets,modules,unclassified:[]});
  groundContacts({parts,nets,modules,unclassified:[]},pads);
  const owners = new Map<string, string[]>(),
    producers = new Map<string, string[]>();
  for (const m of modules) {
    for (const id of m.refs) {
      if (!owners.has(id)) owners.set(id, []);
      owners.get(id)!.push(m.id);
    }
    for (const n of m.outputs) {
      if (m.inputs.includes(n) || isG(n)) continue;
      if (!producers.has(n)) producers.set(n, []);
      producers.get(n)!.push(m.id);
    }
  }
  const byId = new Map(modules.map((m) => [m.id, m]));
  const converters = new Set(['LDO', 'Buck', 'Boost', 'Buck-Boost', 'Load switch', 'Switching regulator']);
  for (const m of modules) {
    m.shared = m.refs.filter((id) => owners.get(id)!.length > 1);
    m.dependencies = unique([...m.inputs, ...m.controls].flatMap((n) => {
      const ids = producers.get(n) ?? [];
      if (!converters.has(m.type) || n !== m.inputs[0]) return ids;
      const drivers = unique(netMap.get(n)?.sources ?? []);
      if (!ids.length && !drivers.length) return [];
      const source = ids.length === 1 ? byId.get(ids[0]) : undefined;
      if (source && source !== m && source.outputs[0] === n) {
        // A converter with separate returns supplies only its secondary domain.
        const reference = source.type === 'AC-DC port' || source.type === 'Isolated supply'
          ? source.outputs[1] : converters.has(source.type) ? source.ground : undefined;
        if (reference && reference === m.ground && drivers.every(ref => ref === source.refs[0]))
          return [source.id];
      }
      m.missing.push('UNKNOWN 上游供电源或参考地不唯一');
      m.simulatable = false;
      return [];
    })).filter(
      (id) => id !== m.id,
    );
  }
  // Kosaraju's two iterative passes avoid recursion on long cascades.
  const rev = new Map(modules.map((m) => [m.id, [] as string[]]));
  const seen = new Set<string>(),
    finish: string[] = [];
  for (const m of modules) {
    for (const dep of m.dependencies) rev.get(dep)!.push(m.id);
    if (seen.has(m.id)) continue;
    const stack = [{ mod: m, i: 0 }];
    seen.add(m.id);
    while (stack.length) {
      const top = stack[stack.length - 1];
      const next = top.mod.dependencies[top.i++];
      if (next === undefined) {
        finish.push(top.mod.id);
        stack.pop();
      } else if (!seen.has(next)) {
        seen.add(next);
        stack.push({ mod: byId.get(next)!, i: 0 });
      }
    }
  }
  seen.clear();
  for (const root of finish.reverse()) {
    if (seen.has(root)) continue;
    const comp = [root];
    seen.add(root);
    for (const id of comp)
      for (const next of rev.get(id)!)
        if (!seen.has(next)) {
          seen.add(next);
          comp.push(next);
        }
    if (comp.length > 1) for (const id of comp) byId.get(id)!.feedback = true;
  }
  const graph = {
    pcbEvidence: pinEvidence(parts, pads, physicalRef, aliases),
    emptyPads: emptyPadEvidence(parts, pads, physicalRef),
    parts,
    nets,
    modules,
    unclassified: parts.filter((p) => !owners.has(p.id)).map((p) => p.id),
  };
  appendBoardPower(graph);
  augmentPoweredSPI(graph);
  // Label unknown islands from actual signal nets only. Never add inferred edges.
  const pending = new Set(active.filter(p => p.kind === 'Unknown' && !owners.has(p.id)));
  const visited = new Set<string>();
  for (const seed of [...pending]) {
    if (!pending.delete(seed)) continue;
    const island = [seed], neighbors = new Set<string>();
    for (const p of island) for (const node of p.nodes) {
      const net = netMap.get(node);
      if (!net || net.ground || powerPorts.has(node) || visited.has(node)) continue;
      visited.add(node);
      for (const peer of at(node)) {
        if (pending.delete(peer)) island.push(peer);
        for (const owner of owners.get(peer.id) ?? []) neighbors.add(owner);
      }
    }
    for (const p of island) p.adjacentModule = neighbors.size === 1 ? [...neighbors][0] : 'UNKNOWN';
  }
  return graph;
}





