// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphModule, GraphPart, UniversalGraph } from './universalGraph.ts';
import { passiveNetwork } from './passiveNetwork.ts';
import type { SimulationPlan, SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';

const button = 'Button continuity';
const cable = 'Connector loop';
const rc = (p: GraphPart) =>
  p.fitted &&
  (p.kind === 'R' || p.kind === 'C') &&
  p.nodes.length === 2 &&
  p.nodes.every(Boolean) &&
  p.nodes[0] !== p.nodes[1] &&
  Number.isFinite(p.si) &&
  p.si! > 0;

// Select only complete two-wire paths. Unwired pins and chassis metalwork must
// never become a guessed return. Bare port pairs need a second physical port.
export function augmentContacts(g: UniversalGraph) {
  const ports = g.parts.filter((p) => p.fitted && p.kind === 'Connector');
  const buttons = g.parts.filter((p) => p.fitted && p.kind === 'Button');
  if (!ports.length && !buttons.length) return;
  const nets = new Map(g.nets.map((n) => [n.id, n]));
  const ground = (n: string) => !!nets.get(n)?.ground;
  const branches = new Map<string, GraphPart[]>();
  for (const p of g.parts.filter(rc))
    for (const n of p.nodes) {
      if (ground(n)) continue;
      if (!branches.has(n)) branches.set(n, []);
      branches.get(n)!.push(p);
    }
  let serial = g.modules.reduce(
    (k, m) => (/^m\d+$/.test(m.id) ? Math.max(k, Number(m.id.slice(1)) + 1) : k),
    0,
  );
  const owned = new Set(g.modules.filter((m) => [button, cable].includes(m.type)).flatMap((m) => m.refs));
  function add(type: string, parts: GraphPart[], a: string, b: string, why: string, target?: string) {
    const refs = parts.map((p) => p.id);
    g.modules.push({
      id: 'm' + serial++,
      type,
      refs,
      inputs: [a, b],
      outputs: target ? [target] : [],
      nets: [...new Set([a, b, ...(target ? [target] : [])])],
      ground: ground(b) ? b : undefined,
      evidence: [why],
      confidence: 0.6,
      missing: ['缺实测接触电阻和外接工况'],
      parameters: {},
      dependencies: [],
      shared: [],
      controls: [],
      feedback: false,
      simulatable: false,
    });
  }
  for (const p of buttons) {
    if (owned.has(p.id) || p.nodes.some((n) => !n) || ![2, 4].includes(p.nodes.length)) continue;
    const pair = [...new Set(p.nodes)];
    if (pair.length !== 2 || pair.every(ground)) continue;
    // Four-pin tactile switches without a contact map are only unambiguous
    // as a two-node fixture when both sides are already strapped in pairs.
    let evidence = '按键两端接线明确，测试释放和闭合两个假设状态';
    if (p.nodes.length === 4 && p.nodes.filter((n) => n === pair[0]).length !== 2) {
      // C393942 is SPST with two additional mounting pins. Do not generalize 3:1 wiring.
      if (
        p.partNumber !== 'TS24CA' ||
        !/^SHOU HAN/i.test(p.manufacturer ?? '') ||
        p.footprint !== 'SMD,4.6x1.8mm'
      )
        continue;
      const pins = new Map(p.endpoints.map((e) => [e.number, e.node]));
      const ret = pins.get('1');
      if (
        !ret ||
        !ground(ret) ||
        !pins.get('2') ||
        pins.get('2') === ret ||
        pins.get('3') !== ret ||
        pins.get('4') !== ret
      )
        continue;
      evidence =
        '首韩 TS24CA · C393942 单刀单掷，按 1–2 触点假设，3、4 与 1 同地；仅验证此接法 · https://www.lcsc.com/product-detail/tactile%20switches_shou%20han_ts24ca_C393942.html';
    }
    const [a, b] = ground(pair[0]) ? pair.reverse() : pair;
    if (!nets.get(a)?.members.some((id) => id !== p.id)) continue;
    const parallel = (branches.get(a) ?? []).filter((t) => t.nodes.includes(b) && t.kind === 'R');
    add(button, [p, ...parallel], a, b, evidence);
  }
  const candidates = new Map<string, GraphPart[]>();
  const accessible = (p: GraphPart) =>
    p.endpoints.filter((e) => e.node && !/^(NC|SHIELD|SHELL|MP|CASE|TAB|SH)\d*$/.test(e.role));
  const returns = new Map<string, string>();
  for (const p of ports) {
    const pins = accessible(p);
    const grounds = [...new Set(pins.map((e) => e.node).filter(ground))];
    if (grounds.length !== 1 || nets.get(grounds[0])?.loads.length) continue;
    returns.set(p.id, grounds[0]);
    for (const n of new Set(pins.map((e) => e.node).filter((n) => !ground(n)))) {
      if (!candidates.has(n)) candidates.set(n, []);
      candidates.get(n)!.push(p);
    }
  }
  const paired = new Set<string>();
  const list = (n: string, p: GraphPart) =>
    candidates.get(n)?.find((t) => t !== p && returns.get(t.id) === returns.get(p.id));
  const pin = (p: GraphPart, n: string) => accessible(p).find((e) => e.node === n)!.number;
  for (const p of ports) {
    const b = returns.get(p.id);
    if (!b || owned.has(p.id) || paired.has(p.id)) continue;
    const nodes = [
      ...new Set(
        accessible(p)
          .map((e) => e.node)
          .filter((n) => !ground(n)),
      ),
    ].sort();
    // Prioritize a real series element, then a shunt load, then a wired pair.
    const choices = nodes.flatMap((a) => {
      const edges = branches.get(a) ?? [];
      const shunts = edges.filter((t) => t.nodes.includes(b));
      const series = edges
        .filter((t) => t.kind === 'R' && !t.nodes.some(ground))
        .map((t) => t.nodes.find((n) => n !== a)!)
        .sort();
      for (const dest of series) {
        const peer = list(dest, p);
        if (peer) return [{ a, peer, dest, parts: edges.filter((t) => t.nodes.includes(dest)), rank: 0 }];
      }
      const peer = list(a, p);
      return shunts.length || peer ? [{ a, peer, dest: a, parts: shunts, rank: shunts.length ? 1 : 2 }] : [];
    });
    const path = choices.sort((l, r) => l.rank - r.rank)[0];
    if (!path) continue;
    const { a, peer, dest, parts } = path;
    const label = (t: GraphPart, n: string) => t.id + ' [' + pin(t, n) + ' / ' + pin(t, b) + ']';
    add(
      cable,
      [p, ...(peer ? [peer] : []), ...parts],
      a,
      b,
      label(p, a) + (peer ? ' → ' + label(peer, dest) : ' → 板上并联支路'),
      dest,
    );
    paired.add(p.id);
    if (peer) paired.add(peer.id);
  }
}

export function contactBench(
  g: UniversalGraph,
  m: GraphModule,
  options: { voltage?: number; loadOhms?: number } = {},
): SimulationJob[] {
  if (m.type !== button && m.type !== cable) return [];
  const index = new Map(g.parts.map((p) => [p.id, p]));
  const parts = m.refs.map((r) => index.get(r)!);
  const [a, b] = m.inputs,
    dest = m.outputs[0] ?? a;
  if (!a || !b || a === b || parts.some((p) => !p?.fitted)) throw Error('接触路径无效');
  const sw = m.type === button;
  const peer = !sw && parts[1]?.kind === 'Connector';
  const loads = parts.slice(peer ? 2 : 1);
  if (!sw && !peer && !loads.length) throw Error('未接负载');
  const voltage = options.voltage ?? 1,
    load = options.loadOhms ?? (sw ? 10000 : 1000);
  if (![voltage, load].every((v) => Number.isFinite(v) && v > 0)) throw Error('激励或阻抗无效');
  const ac = loads.some((p) => p.kind === 'C');
  return (sw ? [1e12, 0.05] : [0.05]).map((r) => {
    const nodes: Record<string, string> = Object.create(null),
      devices: Record<string, string> = Object.create(null);
    nodes[a] = 'n1';
    nodes[b] = '0';
    if (dest !== a) nodes[dest] = 'n2';
    const lines = ['Vdrive source ref ' + (ac ? 'DC 0 AC ' + voltage : '0')];
    devices[parts[0].id] = 'rcontact';
    if (sw) lines.push('Rreturn ref 0 0.05', 'Rpull source n1 ' + load, 'Rcontact n1 0 ' + r);
    else {
      lines.push('Rreturn ref 0 ' + r, 'Rcontact source n1 ' + r);
      if (peer) {
        devices[parts[1].id] = 'rpeer';
        lines.push('Rpeer ' + nodes[dest] + ' pin ' + r, 'Rload pin ret ' + load, 'RpeerReturn ret 0 ' + r);
      } else if (options.loadOhms !== undefined) lines.push('Rload n1 0 ' + load);
    }
    for (const [i, p] of loads.entries()) {
      if (!rc(p) || p.nodes.some((n) => !nodes[n])) throw Error('无效外围支路');
      devices[p.id] = p.kind.toLowerCase() + i;
      lines.push([devices[p.id], ...p.nodes.map((n) => nodes[n]), p.si].join(' '));
    }
    const mode = ac ? 'ac' : 'dc';
    return {
      moduleId: m.id,
      mode,
      diagnostic: true,
      refs: m.refs,
      devices,
      nodes,
      scenario: sw ? (r > 1 ? '按键释放' : '按键闭合') : '连接器双线回路',
      probe: sw ? 'v(n1)' : 'i(vdrive)',
      assumption: [
        m.evidence[0],
        sw
          ? '假设常开，触点 ' + r + ' Ω，回线 50 mΩ，上拉 ' + load + ' Ω'
          : '每触点假设 50 mΩ，仅选定一对引脚，' +
            (peer || options.loadOhms !== undefined ? '外部负载 ' + load + ' Ω' : '仅板上支路'),
        (ac ? '1 Hz–1 MHz 小信号 ' : '直流扫描 0–') +
          voltage +
          ' V，测试方向为假设，仅局部通路，不含区外负载、抖动及协议',
      ].join(' · '),
      netlist: deck(lines.join('\n'), mode, ac ? '10 1 1e6' : 'Vdrive 0 ' + voltage + ' ' + voltage / 100),
    };
  });
}

// A module can identify setting or compensation parts without stamping them
// in the behavioural deck. Exercise only uncovered, electrically anchored
// branches. Never extend a skipped module or imply that its controller passed.
export function appendPeripheralJobs(
  g: UniversalGraph,
  plan: SimulationPlan,
  opts: { voltage?: number; loadOhms?: number; sweepA?: number; currentA?: number },
) {
  if (opts.sweepA !== undefined || opts.currentA !== undefined) return;
  const covered = new Set(plan.jobs.flatMap((j) => j.refs));
  const enabled = new Set(plan.jobs.map((j) => j.moduleId));
  const owner = new Map<string, GraphModule>();
  for (const m of g.modules)
    if (enabled.has(m.id)) for (const id of m.refs) if (!covered.has(id) && !owner.has(id)) owner.set(id, m);
  if (!owner.size) return;
  const nets = new Map(g.nets.map((n) => [n.id, n]));
  const parts = new Map(g.parts.map((p) => [p.id, p]));
  const ground = (n: string) => nets.get(n)?.ground;
  const usable = (p: GraphPart) =>
    rc(p) ||
    (p.kind === 'L' &&
      p.fitted &&
      p.nodes.length === 2 &&
      p.nodes.every(Boolean) &&
      p.nodes[0] !== p.nodes[1] &&
      Number.isFinite(p.si) &&
      p.si! > 0);
  const pairKey = (p: GraphPart) => JSON.stringify([...p.nodes].sort());
  const parallel = new Map<string, GraphPart[]>();
  for (const p of g.parts)
    if (usable(p)) {
      const k = pairKey(p);
      if (!parallel.has(k)) parallel.set(k, []);
      parallel.get(k)!.push(p);
    }
  for (const [id, m] of owner) {
    const p = parts.get(id);
    if (!p || covered.has(id) || !usable(p) || p.nodes.every(ground)) continue;
    if (p.nodes.some((n) => !nets.get(n)?.members.some((r) => r !== id && parts.get(r)?.fitted))) continue;
    const [a, b] = ground(p.nodes[0]) ? [p.nodes[1], p.nodes[0]] : p.nodes;
    if (ground(b) && nets.get(b)?.loads.length) continue;
    const group = parallel.get(pairKey(p))!;
    // Parallel ideal inductors are not uniquely solvable at the DC bias point.
    if (group.length > 100 || group.filter((q) => q.kind === 'L').length > 1) continue;
    const refs = group.map((q) => q.id);
    const [job] = passiveNetwork(g, { ...m, type: 'Passive port', inputs: [a, b], refs }, opts);
    job.scenario = '外围阻抗 · ' + id;
    job.assumption = '未进入主模型的外围支路，按实际同端并联关系测量，未接入控制器 · ' + job.assumption;
    plan.jobs.push(job);
    for (const ref of refs) covered.add(ref);
  }
}
