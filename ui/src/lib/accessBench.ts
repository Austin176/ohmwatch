// SPDX-License-Identifier: AGPL-3.0-only
import { bindMasters } from './i2cMaster.ts';
import type { UniversalGraph, GraphPart, GraphModule } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { deck } from './spice.ts';
const kind = 'Probe loading';
function contact(p: GraphPart) {
  return (p.kind === 'Test point' || p.kind === 'Connector') && p.endpoints.length === 1 && !!p.nodes[0];
}
const slots = ['AFC01-S40FCA-00', 'AFC07-S40ECA-00'];
function fingers(p: GraphPart) {
  return p.endpoints.filter((e) => /^(?:[1-9]|[1-3]\d|40)$/.test(e.number ?? ''));
}
function slot(p: GraphPart) {
  return (
    slots.includes(p.partNumber ?? '') &&
    /^JS\b|^JUSHUO\b/i.test(p.manufacturer ?? '') &&
    p.footprint?.includes('0.5mm') &&
    new Set(fingers(p).map((e) => e.number)).size === 40 &&
    fingers(p).length === 40
  );
}
export function augmentAccess(g: UniversalGraph) {
  bindMasters(g);
  const fitted = g.parts.filter((p) => p.fitted && !p.issues.length);
  const probes = fitted.filter(contact);
  if (!probes.length) return;
  const groups = new Map<string, GraphPart[]>();
  for (const p of fitted)
    for (const n of new Set(p.nodes)) {
      if (!n) continue;
      if (!groups.has(n)) groups.set(n, []);
      groups.get(n)!.push(p);
    }
  const ground = new Set(g.nets.filter((n) => n.ground).map((n) => n.id));
  const seen = new Set(g.modules.filter((m) => m.type === kind).map((m) => m.refs[0]));
  for (const probe of probes) {
    const n = probe.nodes[0];
    if (ground.has(n) || seen.has(probe.id)) continue;
    const branch = groups.get(n)!;
    const shunts = branch.filter(
      (p) =>
        (p.kind === 'C' || p.kind === 'R') &&
        p.nodes.length === 2 &&
        Number.isFinite(p.si) &&
        p.si! > 0 &&
        p.nodes.some((x) => ground.has(x)),
    );
    const ports = branch.filter((p) => slot(p) && fingers(p).filter((e) => e.node === n).length === 1);
    const paired = ports.length === 2 && ports[0].partNumber !== ports[1].partNumber;
    const grounds = new Set(
      [...shunts, ...(paired ? ports : [])].flatMap((p) =>
        (slot(p) ? fingers(p).map((e) => e.node) : p.nodes).filter((x) => ground.has(x)),
      ),
    );
    if (grounds.size !== 1 || (!shunts.length && !paired)) continue;
    const ret = [...grounds][0];
    const fpc = paired && ports.every((p) => fingers(p).some((e) => e.node === ret)) ? ports : [];
    if (!shunts.length && !fpc.length) continue;
    for (const p of fpc) if (p.kind === 'Unknown') p.kind = 'Connector';
    const clips = groups.get(ret)!.filter(contact);
    const clip = clips.length === 1 ? clips[0] : undefined;
    const refs = [probe, ...(clip ? [clip] : []), ...fpc, ...shunts].map((p) => p.id);
    const evidence = fpc.map(
      (p) =>
        p.id +
        ' 脚 ' +
        fingers(p).find((e) => e.node === n)!.number +
        ' / 回线脚 ' +
        fingers(p).find((e) => e.node === ret)!.number +
        ' ' +
        (p.partNumber === slots[0]
          ? 'https://item.szlcsc.com/253933.html'
          : 'https://jlcpcb.com/partdetail/AFC07-S40ECA-00/C262648'),
    );
    g.modules.push({
      id: 'access' + g.modules.length,
      type: kind,
      refs,
      inputs: [n, ret],
      outputs: [],
      nets: [n, ret],
      ground: ret,
      evidence: [clip ? '测试点回线 ' + clip.id : '外接地夹假设，未指定实体回线接头', ...evidence],
      parameters: { clip: clip ? 1 : 0, slots: fpc.length },
      dependencies: [],
      shared: [],
      controls: [],
      feedback: false,
      simulatable: false,
      confidence: 0.55,
      missing: ['未测接触阻抗和板外负载'],
    });
  }
}
export function accessBench(
  g: UniversalGraph,
  m: GraphModule,
  options: { voltage?: number; loadOhms?: number } = {},
): SimulationJob[] {
  if (m.type !== kind) return [];
  const amp = options.voltage ?? 1,
    load = options.loadOhms ?? 1e7;
  if (!Number.isFinite(amp) || !Number.isFinite(load) || amp <= 0 || load <= 0)
    throw Error('探针激励及负载必须为正');
  const index = new Map(g.parts.map((p) => [p.id, p]));
  const parts = m.refs.map((id) => index.get(id)!);
  const [n, ret] = m.inputs;
  if (
    parts.some((p) => !p?.fitted || p.issues.length) ||
    parts[0].nodes[0] !== n ||
    !contact(parts[0]) ||
    !ret ||
    ret === n
  )
    throw Error('探针接线无效');
  const offset = 1 + m.parameters.clip;
  const ports = parts.slice(offset, offset + m.parameters.slots);
  const shunts = parts.slice(offset + ports.length);
  if (!shunts.length && ports.length !== 2) throw Error('缺实际测量通路');
  const devices: Record<string, string> = Object.create(null);
  const lines = ['Vstim drive 0 AC ' + amp, 'Rtip probe signal 0.05', 'Rclip ref 0 0.05'];
  devices[parts[0].id] = 'rtip';
  if (m.parameters.clip) devices[parts[1].id] = 'rclip';
  for (const [i, p] of shunts.entries()) {
    if (!p.nodes.includes(n) || !p.nodes.includes(ret) || !p.si || p.si <= 0 || !['R', 'C'].includes(p.kind))
      throw Error('无效并联支路');
    const key = p.kind + i;
    lines.push(key + ' signal ref ' + p.si);
    devices[p.id] = key.toLowerCase();
  }
  const common =
    m.evidence.join(' · ') +
    ' · 局部小信号夹具，触点与回线均假设 50 mΩ，仅测同网直接支路，未模拟板外功能、传输线和有源负载。';
  const pair = ports.length === 2;
  if (pair) {
    lines.push(
      'Rsource drive send 50',
      'Rlaunch send signal 0.05',
      'RlaunchG ref sourceg 0.05',
      'Rreceive signal recv 0.05',
      'RreceiveG ref recvg 0.05',
      'Rin recv recvg 1meg',
      'Cin recv recvg 5p',
      'Rprobe probe 0 ' + load,
    );
    // Drive through both connector pins with the fixture negative at sourceg.
    lines[0] = 'Vstim drive sourceg AC ' + amp;
    devices[ports[0].id] = 'rlaunch';
    devices[ports[1].id] = 'rreceive';
  } else lines.push('Rsource drive probe 50');
  return (pair ? [1, 12] : [0]).map((pf) => ({
    moduleId: m.id,
    refs: m.refs,
    mode: 'ac',
    diagnostic: true,
    devices,
    nodes: { [n]: 'signal', [ret]: 'ref' },
    scenario: pair ? '双 FPC · 探针 ' + pf + ' pF' : '单针 · 直连支路导纳',
    probe: pair ? 'v(recv)' : 'i(vstim)',
    assumption:
      common +
      (pair
        ? '假设双插座同时使用，源阻 50 Ω，接收端 1 MΩ 并 5 pF，探针 ' +
          load +
          ' Ω 并 ' +
          pf +
          ' pF，接收点相对探针地。'
        : '源阻 50 Ω，测源电流，含夹具串联阻抗。') +
      ' AC ' +
      amp +
      ' V',
    netlist: deck([...lines, ...(pf ? ['Cprobe probe 0 ' + pf + 'p'] : [])].join('\n'), 'ac', '10 1 100meg'),
  }));
}
