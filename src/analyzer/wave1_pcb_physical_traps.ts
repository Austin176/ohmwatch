// SPDX-License-Identifier: AGPL-3.0-only
import type { PcbPadSummary as Pad, PcbTraceSegment as Track, ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { BoardPolicy } from '../policy/boardPolicy.ts';
import type { AuditFinding } from './types.ts';
import { copperDistanceMil, copperFeatures, incompletePcbGeometry, onReferenceCopper } from './pcbCopperGeometry.ts';
import { isGroundNet, parseResistanceOhms } from './netParsers.ts';
import { RF, TRACE, VIA, XTAL } from './wave1_pcb_contracts.ts';

const mm = 0.0254;
type Options = { policy?: BoardPolicy; evaluated?: Set<string>; uncertain?: Set<string> };
type Point = { xMil: number; yMil: number };
type Box = { minX: number; maxX: number; minY: number; maxY: number };
const valid = (p: Point) => Number.isFinite(p.xMil) && Number.isFinite(p.yMil);
const outer = (layer: number) => layer === 1 || layer === 2;
const model = (c: ProjectComponent) => [c.partNumber, c.displayName, c.footprint, c.value].join(' ');
const pin = (c: ProjectComponent, p: Pad) => c.pins.find(k => k.number === p.pinNumber && k.net === p.net)?.name.toUpperCase() ?? '';
const trackOK = (t: Track) => !t.estimatedSize && t.widthMil > 0 &&
  [t.x1Mil, t.y1Mil, t.x2Mil, t.y2Mil, t.widthMil].every(Number.isFinite);
const mid = (t: Track) => ({ xMil: (t.x1Mil + t.x2Mil) / 2, yMil: (t.y1Mil + t.y2Mil) / 2 });

function report(out: AuditFinding[], ruleId: string, designators: string[], nets: string[], at: Point,
  layer: string, title: string, detail: string, fix: string) {
  const x = at.xMil * mm, y = at.yMil * mm;
  const where = layer + ' (' + x.toFixed(2) + ', ' + y.toFixed(2) + ') mm';
  out.push({ ruleId, designators: [...new Set(designators)], nets: [...new Set(nets.filter(Boolean))],
    pcbRegion: { x, y, layer }, title, evidence: where + '，' + detail, suggestion: where + '，' + fix,
    category: 'dfm', authority: 'L2', severity: ruleId === XTAL ? 'medium' : 'high',
    conclusion: 'RISK', reviewStatus: 'REVIEW_REQUIRED', autoFixable: false,
    factSources: ['eda_direct', 'conditional_inference'] });
}

// A candidate needs two distinct power terminals. A rail name or a shunt
// value alone says nothing about which branch actually carries the load.
function powerPaths(s: ProjectSnapshot, parts: Map<string, ProjectComponent>, options: Options) {
  const ends = new Map<string, { p: Pad; role: string; load?: number }[]>();
  const switchNets = switchNodes(s);
  for (const p of s.pcbPads ?? []) {
    const c = parts.get(p.designator);
    if (!c || !p.net || isGroundNet(p.net)) continue;
    const name = pin(c, p), part = model(c);
    const load = options.policy?.operatingConditions?.componentLoads?.[p.designator]?.currentA;
    let role = '';
    if (/(?:type[-_ ]?c|usb[-_ ]?c\b)/i.test(part) && (/^VBUS\d*$/.test(name) ||
        (/^(?:USB[_-]?)?VBUS$/i.test(p.net) && /^[AB](4|9)$/i.test(p.pinNumber)))) role = 'USB-C VBUS';
    else if (/TB6612|DRV8833|DRV8701|H[- ]?BRIDGE/i.test(part) && /^(?:VM\d*|[AB]?OUT[12]?|OUT[AB])$/.test(name)) role = '电机驱动';
    else if (/^(VIN|SW|LX|VOUT)\d*$/.test(name) && c.pins.some(k => /^(SW|LX)\d*$/i.test(k.name)) &&
        c.pins.some(k => /^VIN\d*$/i.test(k.name))) role = '开关稳压器';
    else if (/^L\d/i.test(p.designator) && c.pins.length === 2 && c.pins.some(k => switchNets.has(k.net))) role = '功率电感';
    else if (/^R\d/i.test(p.designator)) {
      const r = parseResistanceOhms(c);
      if (r && r > 0 && r <= 0.1 && (load != null || /shunt|sense|检流|采样/i.test(part))) role = '检流电阻';
    } else if (/^(J|CN|P|M|F|BT)\d/i.test(p.designator) && !/ESD|TVS/i.test(part)) role = '端子';
    else if (/^(VIN|VOUT|VBUS|VM|BAT|VCC|VDD)\d*$/.test(name) && !/ESD|TVS/i.test(part)) role = '供电引脚';
    if (!role) continue;
    const list = ends.get(p.net) ?? [];
    list.push({ p, role, load });
    ends.set(p.net, list);
  }
  return [...ends].flatMap(([net, terminals]) => {
    const refs = [...new Set(terminals.map(t => t.p.designator))];
    if (refs.length !== 2) return [];
    const loads = terminals.flatMap(t => t.load == null ? [] : [t.load]);
    const amps = loads.length ? Math.min(...loads) : undefined;
    const source = terminals.find(t => t.role === 'USB-C VBUS') ?? terminals.find(t => t.role === '电机驱动' ||
      t.role === '检流电阻' || t.role === '开关稳压器' || t.role === '功率电感');
    if (!source || (amps != null && amps < 1.5)) return [];
    if (amps == null && (source.role !== 'USB-C VBUS' ||
      !terminals.some(t => ['开关稳压器', '电机驱动', '检流电阻'].includes(t.role) ||
        (t.role === '供电引脚' && /^VIN\d*$/.test(pin(parts.get(t.p.designator)!, t.p)))))) return [];
    const basis = net + ' ' + source.role + (amps == null ? '，按 USB-C 主干 1.5 A 设计参考（非实测）' : '，声明负载 ' + amps + ' A');
    return [{ net, refs, terminals, basis }];
  });
}

function current(s: ProjectSnapshot, parts: Map<string, ProjectComponent>, out: AuditFinding[], options: Options) {
  const partial = incompletePcbGeometry(s);
  const oz = options.policy?.operatingConditions?.pcbCopperOz ?? s.pcbStackup?.copperWeightOz ?? 1;
  for (const { net, refs, terminals, basis } of powerPaths(s, parts, options)) {
    const unknown = () => { options.uncertain?.add(TRACE); options.uncertain?.add(VIA); };
    if (!s.pcbTraceSegments || !s.pcbVias || !s.pcbCopperAreas || partial.vias ||
        (s.pcbRouting && s.pcbRouting.totalTraceSegments !== s.pcbTraceSegments.length) ||
        s.pcbDrcApiFailures?.some(f => /Line|Pour|Copper|Arc/.test(f))) { unknown(); continue; }
    const tracks = s.pcbTraceSegments.filter(t => t.net === net);
    const pads = s.pcbPads!.filter(p => p.net === net);
    const vias = s.pcbVias.filter(v => v.net === net);
    // A pour or plated pad could bypass a cut anywhere on the net. Avoid
    // asserting a unique path where this outer-layer graph cannot prove it.
    if (s.pcbCopperAreas.some(a => a.net === net) || tracks.length + pads.length + vias.length > 500 ||
        tracks.some(t => !outer(t.layer) || !trackOK(t)) || pads.some(p => !outer(p.layer) || p.drillMil || !valid(p)) ||
        vias.some(v => !valid(v) || v.plated === false || (v.layers?.length && !(v.layers.includes(1) && v.layers.includes(2))))) {
      unknown(); continue;
    }
    const features = [...copperFeatures(tracks, pads, [], 2)];
    if (features.some(f => f.incomplete)) { unknown(); continue; }
    // Both faces of a through via share one vertex. Removing a vertex
    // must disconnect every source pad from every load pad.
    const nodes = [...features, ...vias.map(v => ({ net, layer: 0, x1Mil: v.xMil, x2Mil: v.xMil,
      y1Mil: v.yMil, y2Mil: v.yMil, widthMil: v.diameterMil }))];
    const adj = nodes.map(() => [] as number[]);
    nodes.forEach((a, i) => {
      for (let j = 0; j < i; j++) {
        const b = nodes[j];
        if (a.layer && b.layer && a.layer !== b.layer) continue;
        if (copperDistanceMil(a, b) === 0) { adj[i].push(j); adj[j].push(i); }
      }
    });
    const indices = refs.map(ref => terminals.filter(t => t.p.designator === ref).map(t => tracks.length + pads.indexOf(t.p)));
    function connected(skip: number) {
      const seen = new Set(indices[0]);
      for (const i of seen) for (const j of adj[i]) if (j !== skip) seen.add(j);
      return indices[1].some(i => seen.has(i));
    }
    if (!connected(-1)) { unknown(); continue; }
    const thin = tracks.filter((t, i) => t.widthMil <= 10 &&
      Math.hypot(t.x1Mil - t.x2Mil, t.y1Mil - t.y2Mil) * mm > 1.5 &&
      (s.pcbStackup?.layers?.find(l => l.id === t.layer)?.copperOz ?? oz) <= 1 && !connected(i))
      .sort((a, b) => a.widthMil - b.widthMil)[0];
    options.evaluated?.add(TRACE);
    if (thin) report(out, TRACE, refs, [net], mid(thin), 'L' + thin.layer,
      '电源主干过细，重载时可能发热、掉压或重启',
      basis + '，按外层 1 oz 筛查，必经段仅 ' + thin.widthMil + ' mil (' + (thin.widthMil * mm).toFixed(3) + ' mm)。',
      '按实际电流和铜厚复核，主干优先加宽到 25–40 mil (0.64–1.02 mm) 或用同网铺铜分流。');
    if (vias.length === 1 && !connected(features.length) &&
        [1, 2].every(l => adj[features.length].some(i => nodes[i].layer === l))) {
      options.evaluated?.add(VIA);
      const v = vias[0];
      if (v.holeDiameterMil > 12) continue;
      report(out, VIA, refs, [net], v, 'Top/Bottom', '电源换层只靠一个小孔，重载时孔壁可能发热',
        basis + '，唯一过孔孔径 ' + v.holeDiameterMil + ' mil (' + (v.holeDiameterMil * mm).toFixed(3) + ' mm)。',
        '在换层点并联 2–4 颗过孔，孔径可从 0.30 mm 起，按孔铜厚度和电流复核。');
    }
  }
}

// Clip a centerline to the open box. A boundary touch is not a crossing.
function crossing(box: Box, a: Point, b: Point): Point | undefined {
  if (!valid(a) || !valid(b)) return;
  let lo = 0, hi = 1;
  for (const [start, delta, min, max] of [[a.xMil, b.xMil - a.xMil, box.minX, box.maxX],
    [a.yMil, b.yMil - a.yMil, box.minY, box.maxY]]) {
    if (!delta) { if (start <= min || start >= max) return; continue; }
    const p = (min - start) / delta, q = (max - start) / delta;
    lo = Math.max(lo, Math.min(p, q)); hi = Math.min(hi, Math.max(p, q));
    if (hi <= lo) return;
  }
  const t = (lo + hi) / 2;
  return { xMil: a.xMil + t * (b.xMil - a.xMil), yMil: a.yMil + t * (b.yMil - a.yMil) };
}
const through = (box: Box, t: Track) => trackOK(t) ? crossing(box,
  { xMil: t.x1Mil, yMil: t.y1Mil }, { xMil: t.x2Mil, yMil: t.y2Mil }) : undefined;

// Work in the measured pad frame, independent of library origin, board
// mirroring and rotation sign. Only a unique U pattern defines a direction.
function antenna(pads: Pad[], c3: boolean) {
  const candidates: Box[] = [];
  for (const swap of [false, true]) for (const sign of [-1, 1]) {
    const points = pads.map(p => ({ pin: p.pinNumber, u: swap ? p.yMil : p.xMil, v: sign * (swap ? p.xMil : p.yMil) }));
    const us = points.map(p => p.u), vs = points.map(p => p.v);
    const left = Math.min(...us), right = Math.max(...us), base = Math.min(...vs), end = Math.max(...vs);
    const width = (right - left) * mm, height = (end - base) * mm;
    if (width < 14 || width > 19 || height < 11 || height > 27) continue;
    const sides = [left, right].map(x => points.filter(p => Math.abs(p.u - x) * mm < 0.35).sort((a,b) => b.v-a.v));
    const pitch = c3 ? 1.5 : 1.27;
    if (!sides.every(row => row.length >= 7 && (end - row[0].v) * mm < 0.35 &&
        row.slice(1).every((p,i) => Math.abs((row[i].v - p.v) * mm - pitch) < 0.1))) continue;
    const middle = points.filter(p => Math.min(p.u - left, right - p.u) * mm > 1);
    if (middle.some(p => (end - p.v) * mm < 1)) continue;
    // ESP32-C3-WROOM-02 datasheet Fig. 11-1: two rows only. Pins
    // 1 and 18 flank the antenna. Require the full sequence on both sides.
    if (c3) {
      const first = sides.find(row => row[0].pin === '1');
      const last = sides.find(row => row[0].pin === '18');
      if (first?.length !== 9 || last?.length !== 9 ||
          first.some((p,i) => p.pin !== String(i+1) || last[i].pin !== String(18-i))) continue;
    } else if (middle.filter(p => (p.v - base) * mm < 0.4).length < 4) continue;
    // Inset the antenna core from the final castellations and module edges.
    const a = sign * (end + 2 / mm), b = sign * (end + 5 / mm);
    const low = Math.min(a, b), high = Math.max(a, b);
    candidates.push(swap ? { minX: low, maxX: high, minY: left, maxY: right } :
      { minX: left, maxX: right, minY: low, maxY: high });
  }
  return candidates.length === 1 ? candidates[0] : undefined;
}

function radio(s: ProjectSnapshot, parts: Map<string, ProjectComponent>, out: AuditFinding[], options: Options) {
  for (const c of s.pcbComponents ?? []) {
    const part = parts.get(c.designator);
    const id = [part && model(part), c.footprint].join(' ').toUpperCase().replace(/_/g, '-');
    if (!/\bESP32-(?:(?:S3|C3)-)?(?:WROOM|WROVER)(?:-32[ED]?|-1|-02|-E|-B)?(?![A-Z0-9])/.test(id) ||
        /WROOM-(?:32U|1U|02U)|WROVER-I|WROVER-.*U\b|EXTERNAL|IPEX|U\.FL/.test(id)) continue;
    const pads = s.pcbPads!.filter(p => p.designator === c.designator);
    const box = antenna(pads, id.includes('ESP32-C3-WROOM-02'));
    if (!box || !outer(c.layer) || pads.some(p => !valid(p) || p.estimatedSize || p.layer !== c.layer) ||
        (c.rotationDeg != null && c.rotationDeg % 90 !== 0)) { options.uncertain?.add(RF); continue; }
    const center = { xMil: (box.minX + box.maxX) / 2, yMil: (box.minY + box.maxY) / 2 };
    const board = s.pcbBoardOutlineMil;
    if (board) {
      box.minX = Math.max(board.minX, box.minX); box.maxX = Math.min(board.maxX, box.maxX);
      box.minY = Math.max(board.minY, box.minY); box.maxY = Math.min(board.maxY, box.maxY);
      if (box.minX >= box.maxX || box.minY >= box.maxY) continue;
      center.xMil = (box.minX + box.maxX) / 2; center.yMil = (box.minY + box.maxY) / 2;
    }
    const hit = (point: Point, layer: string, net: string, kind: string) => report(out, RF, [c.designator], [net],
      point, layer, '天线下方有铜，无线距离可能缩短甚至断联',
      c.designator + ' 末排焊盘外 2–5 mm 的天线区内有 ' + net + ' ' + kind + '。',
      '将模组天线伸出板边，或按封装图在所有铜层画禁止铺铜、走线和过孔的挖空区，至少清除该 3 mm 宽核心带并重新铺铜。');
    const copper = (layer: number) => outer(layer) || (layer >= 15 && layer <= 46);
    const own = (net: string) => /^(?:RF|ANT(?:ENNA)?)(?:$|[_+-])/i.test(net);
    let found = false;
    for (const a of s.pcbCopperAreas ?? []) {
      if (!copper(a.layer) || a.outlineOnly || !a.contoursMil?.length ||
          a.contoursMil.some(r => r.length < 3 || !r.every(valid))) continue;
      let point = onReferenceCopper({ ...center, net: a.net, diameterMil: 0, holeDiameterMil: 0 }, a) ? center : undefined;
      // If the center is in a hole, a contour may still cut the box.
      for (const ring of a.contoursMil) {
        if (point) break;
        for (let i = 0; i < ring.length && !point; i++) point = crossing(box, ring[i], ring[(i + 1) % ring.length]);
      }
      if (point) { hit(point, 'L' + a.layer, a.net, '铺铜'); found = true; break; }
    }
    if (found) continue;
    for (const t of s.pcbTraceSegments ?? []) {
      if (!copper(t.layer) || own(t.net)) continue;
      const point = through(box, t);
      if (point) { hit(point, 'L' + t.layer, t.net, '走线'); found = true; break; }
    }
    if (found) continue;
    const via = s.pcbVias?.find(v => !v.estimatedSize && v.diameterMil > 0 && !own(v.net) && crossing(box, v, v));
    if (via) hit(via, via.layers?.length ? via.layers.map(l => 'L' + l).join('/') : 'Top/Bottom', via.net, '过孔');
    else if (!s.pcbVias || !s.pcbTraceSegments || !s.pcbCopperAreas ||
      s.pcbCopperAreas.some(a => a.outlineOnly || !a.contoursMil?.length)) options.uncertain?.add(RF);
  }
}

function switchNodes(s: ProjectSnapshot) {
  return new Set(s.components.filter(c => c.pins.some(k => /^VIN\d*$/i.test(k.name)))
    .flatMap(c => c.pins.filter(k => /^(?:SW|LX)\d*$/i.test(k.name)).map(k => k.net).filter(Boolean)));
}

function crystals(s: ProjectSnapshot, parts: Map<string, ProjectComponent>, out: AuditFinding[], options: Options) {
  const pads = s.pcbPads!;
  const count = s.pcbStackup?.enabledCopperLayerCount ?? s.pcbStackup?.layerCount ??
    options.policy?.operatingConditions?.pcbLayers ?? s.pcbRouting?.copperLayerCount;
  const switchNets = switchNodes(s);
  for (const c of parts.values()) {
    if (!/^[XY]\d/i.test(c.designator) || !/crystal|晶振|\d\s*[km]hz/i.test(model(c)) ||
        /有源|\b(?:TCXO|VCXO|XO)\b/i.test(model(c))) continue;
    const pair = pads.filter(p => p.designator === c.designator && p.net && !isGroundNet(p.net));
    if (pair.length !== 2 || pair[0].net === pair[1].net || !outer(pair[0].layer) ||
        pair.some(p => p.estimatedSize || !valid(p) || p.layer !== pair[0].layer)) continue;
    const matches = pair.map(p => pads.filter(q => {
      const u = parts.get(q.designator);
      return q.net === p.net && u && /^U\d/i.test(q.designator) && valid(q) && !q.estimatedSize &&
        /(?:^|[/_-])(?:OSC(?:32)?[_-]?(?:IN|OUT)|XTAL[12])(?:$|[/_-])/i.test(pin(u, q));
    }));
    if (matches.some(a => a.length !== 1)) continue;
    const [a, b] = matches.map(m => m[0]);
    const u = parts.get(a.designator)!;
    const input = (p: Pad) => /(?:IN|XTAL1)(?:$|[/_-])/i.test(pin(u, p));
    if (a.designator !== b.designator || input(a) === input(b)) continue;
    const nets = pair.map(p => p.net);
    const caps = [...parts.values()].filter(k => /^C\d/i.test(k.designator) && k.pins.some(p => nets.includes(p.net)) &&
      k.pins.some(p => isGroundNet(p.net))).map(k => k.designator);
    const refs = [c.designator, u.designator, ...caps];
    const fix = '把晶振和负载电容移到主控旁，两条线尽量短且不超过 18 mm，外围包地，开关节点绕开晶振投影。';
    const distances = pair.map((p,i) => Math.hypot(p.xMil - matches[i][0].xMil, p.yMil - matches[i][0].yMil) * mm);
    const i = distances[0] >= distances[1] ? 0 : 1;
    if (distances[i] > 18) report(out, XTAL, refs, nets, pair[i], 'L' + pair[i].layer,
      '晶振离主控太远，可能起振困难或时钟不稳',
      nets[i] + ' 两端焊盘直线距离 ' + distances[i].toFixed(2) + ' mm，超过 18 mm。', fix);
    if (!count || count < 2 || !s.pcbTraceSegments) { options.uncertain?.add(XTAL); continue; }
    const layer = pair[0].layer === 1 ? (count === 2 ? 2 : 15) : (count === 2 ? 1 : 15 + count - 3);
    // Use only the central strip between actual crystal terminals, not
    // the bounding box of the entire oscillator net or its capacitors.
    const [p, q] = pair;
    const len = Math.hypot(q.xMil - p.xMil, q.yMil - p.yMil);
    if (!len) continue;
    const cos = (q.xMil - p.xMil) / len, sin = (q.yMil - p.yMil) / len;
    const local = (x: number, y: number) => ({ xMil: (x-p.xMil)*cos + (y-p.yMil)*sin, yMil: (y-p.yMil)*cos - (x-p.xMil)*sin });
    const half = Math.min(p.padWidthMil ?? 0, p.padHeightMil ?? 0, q.padWidthMil ?? 0, q.padHeightMil ?? 0) / 2;
    if (!(half > 0)) continue;
    for (const t of s.pcbTraceSegments) {
      if (t.layer !== layer || !trackOK(t) || !switchNets.has(t.net)) continue;
      const point = crossing({ minX: 0, maxX: len, minY: -half, maxY: half }, local(t.x1Mil,t.y1Mil), local(t.x2Mil,t.y2Mil));
      if (!point) continue;
      report(out, XTAL, refs, [...nets, t.net],
        { xMil: p.xMil + point.xMil*cos - point.yMil*sin, yMil: p.yMil + point.xMil*sin + point.yMil*cos },
        'L' + layer, '开关电源线从晶振下方穿过，可能干扰时钟',
        t.net + ' 开关节点穿过晶振相邻层，线宽 ' + t.widthMil + ' mil。', fix);
      break;
    }
  }
}

export function runPcbPhysicalTraps(s: ProjectSnapshot, out: AuditFinding[], options: Options = {}) {
  if (!s.pcbPads?.length || incompletePcbGeometry(s).pads || s.malformedRecordCount) return;
  const parts = new Map(s.components.map(c => [c.designator, c]));
  if (parts.size !== s.components.length) return;
  current(s, parts, out, options);
  radio(s, parts, out, options);
  crystals(s, parts, out, options);
}
