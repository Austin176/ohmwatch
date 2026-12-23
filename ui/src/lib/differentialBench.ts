// SPDX-License-Identifier: AGPL-3.0-only
import type { GraphPart, UniversalGraph, GraphModule } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import type { Plot } from './spice.ts';
const valid = (p: GraphPart) => p.fitted && !p.issues.length;
const at = (p: GraphPart, k: number) => p.endpoints.find((e) => e.number === String(k));
const unique = (a: string[]) => a.every(Boolean) && new Set(a).size === a.length;
const rs = 'Half duplex RS485';
function rsPath(g: UniversalGraph, p: GraphPart) {
  const sp =
    p.partNumber === 'SP3485EN-L/TR' &&
    /^MaxLinear\b/i.test(p.manufacturer ?? '') &&
    p.footprint === 'SOIC-8';
  const hg =
    p.partNumber === 'H485EIDQ/TR' &&
    /^HGSEMI\b/i.test(p.manufacturer ?? '') &&
    p.footprint === 'DFN-8-EP(3x3)';
  if (!valid(p) || !(sp || hg) || p.endpoints.length !== (sp ? 8 : 9) || (hg && at(p, 9)?.node)) return;
  const roles = ['RO', sp ? '#RE' : 'RE#', 'DE', 'DI', 'GND', 'A', 'B', 'VCC'];
  if (roles.some((s, i) => at(p, i + 1)?.name !== s)) return;
  const [rx, en, de, tx, ground, a, b, vcc] = roles.map((_, i) => at(p, i + 1)!.node);
  if (
    en !== de ||
    !unique([rx, en, tx, ground, a, b, vcc]) ||
    !g.nets.some((t) => t.id === ground && t.ground)
  )
    return;
  const parts = g.parts.filter(valid);
  const r = parts.filter(
    (t) =>
      t.kind === 'R' && t.nodes.length === 2 && t.nodes.every(Boolean) && t.si! > 0 && Number.isFinite(t.si),
  );
  const paths = (n: string) => [
    { n, q: undefined as GraphPart | undefined },
    ...r
      .filter((t) => t.nodes.includes(n) && !t.nodes.includes(n === a ? b : a) && t.si! <= 100)
      .map((q) => ({ n: q.nodes.find((x) => x !== n)!, q })),
  ];
  for (const x of paths(a))
    for (const y of paths(b)) {
      const pair = [x.n, y.n];
      if (!unique([...pair, ground, vcc, en, tx, rx]) || g.nets.some((t) => t.ground && pair.includes(t.id)))
        continue;
      const port = parts.find(
        (q) => q.kind === 'Connector' && [...pair, ground].every((n) => q.nodes.includes(n)),
      );
      if (!port) continue;
      const shunts = r.filter((t) => pair.every((n) => t.nodes.includes(n)));
      const refs = [p, port, ...(x.q ? [x.q] : []), ...(y.q ? [y.q] : []), ...shunts].map((q) => q.id);
      if (new Set(refs).size !== refs.length) continue;
      return { sp, rx, tx, en, ground, vcc, a, b, x, y, port, shunts, refs };
    }
}
export function augmentRS485(g: UniversalGraph) {
  for (const p of g.parts) {
    const t = rsPath(g, p);
    if (!t) continue;
    p.kind = 'RS485';
    g.modules.push({
      id: 'rs' + g.modules.length,
      type: rs,
      refs: t.refs,
      inputs: [t.tx, t.en, t.vcc],
      outputs: [t.rx, t.a, t.b],
      nets: [...new Set([...p.nodes.filter(Boolean), t.x.n, t.y.n])],
      controls: [t.en],
      ground: t.ground,
      parameters: {},
      confidence: 0.75,
      missing: ['传输线、共模及收发转换时序未测'],
      evidence: [
        t.sp ? 'https://www.maxlinear.com/ds/sp3485.pdf' : 'https://pdf.elecfans.com/p/11297218.html',
      ],
      dependencies: [],
      shared: [],
      feedback: false,
      simulatable: false,
    });
  }
}
export function rsBench(g: UniversalGraph, m: GraphModule): SimulationJob[] {
  if (m.type !== rs) return [];
  const p = g.parts.find((p) => p.id === m.refs[0]),
    t = p && rsPath(g, p);
  if (!t || !p) return [];
  const v = t.sp ? 3.3 : 5;
  const nodes: Record<string, string> = {
    [t.ground]: '0',
    [t.vcc]: 'vcc',
    [t.a]: 'a',
    [t.b]: 'b',
    [t.rx]: 'rx',
    [t.tx]: 'tx',
    [t.en]: 'en',
  };
  const devices: Record<string, string> = { [p.id]: 'xphy', [t.port.id]: 'rjacka' };
  const lines = ['Vcc vcc 0 ' + v];
  for (const [i, x] of [t.x, t.y].entries()) {
    if (x.q) {
      nodes[x.n] = 'n' + i;
      devices[x.q.id] = 'rseries' + i;
      lines.push('Rseries' + i + ' ' + (i ? 'b' : 'a') + ' n' + i + ' ' + x.q.si);
    }
    lines.push((i ? 'RjackB eb ' : 'RjackA ea ') + nodes[x.n] + ' 0.05');
  }
  t.shunts.forEach((q, i) => {
    devices[q.id] = 'rshunt' + i;
    lines.push('Rshunt' + i + ' ' + nodes[t.x.n] + ' ' + nodes[t.y.n] + ' ' + q.si);
  });
  return [true, false].map((send) => {
    const net = [
      'RS485 transceiver',
      ...lines,
      'Ven en 0 ' + (send ? v : 0),
      'Vtx tx 0 ' + (send ? 'PULSE(0 ' + v + ' 2u 10n 10n 2u 4u)' : '0'),
      'Xphy a b tx en rx vcc phy',
      'Rload ea eb 120',
      'Cline ea eb 50p',
      'Rpull rx 0 100k',
      '.subckt phy a b tx en rx vcc',
      '.model driver SW(Ron=20 Roff=1e12 Vt=1 Vh=0.01)',
      '.model decision SW(Ron=10 Roff=1e12 Vt=0 Vh=0.01)',
      'Epos da 0 tx 0 1',
      'Eneg db 0 vcc tx 1',
      'Sa da a en 0 driver',
      'Sb db b en 0 driver',
      'Srx vcc ro a b decision',
      'Sen ro rx vcc en driver',
      'Rpd ro 0 10k',
      'Ra a 0 100k',
      'Rb b 0 100k',
      '.ends',
    ];
    if (!send) net.push('Vexternal ea eb PULSE(-1 1 2u 10n 10n 2u 4u)', 'Vcommon eb 0 1.5');
    net.push(
      '.save v(rx) v(ea) v(eb) v(a) v(b) v(tx) v(en) v(vcc)',
      '.options filetype=ascii',
      '.tran 20n 8u',
      '.end',
      '',
    );
    return {
      moduleId: m.id,
      refs: t.refs,
      nodes,
      devices,
      mode: 'tran',
      scenario: send ? 'RS485 · 发送' : 'RS485 · 接收',
      probe: send ? 'v(ea)' : 'v(rx)',
      netlist: net.join('\n'),
      assumption:
        m.evidence[0] +
        ' · 共用 DE 与低有效接收使能。供电假设 ' +
        v +
        ' V，端口每侧 20 Ω 驱动，外接 120 Ω/50 pF 和 50 mΩ 触点。接收测试 ±1 V，仅测符号与使能，不含共模、保护、切换及协议。',
    };
  });
}
export function canHarness(g: UniversalGraph, j: SimulationJob): SimulationJob[] {
  const parts = g.parts.filter(valid);
  const coil = parts.find(
    (p) =>
      p.partNumber === 'PCAQ7060MW-101' &&
      /^PROD\b/.test(p.manufacturer ?? '') &&
      p.footprint === 'SMD-4P,7x6mm' &&
      p.endpoints.length === 4 &&
      j.nodes[at(p, 1)?.node ?? ''] === 'hi' &&
      j.nodes[at(p, 2)?.node ?? ''] === 'lo',
  );
  if (!coil) return [];
  const h = at(coil, 4)?.node,
    l = at(coil, 3)?.node;
  if (!h || !l || h === l || j.nodes[h] || j.nodes[l]) return [];
  const port = parts.find(
    (p) =>
      p.kind === 'Connector' &&
      p.nodes.length === 3 &&
      p.nodes.includes(h) &&
      p.nodes.includes(l) &&
      p.nodes.some((n) => j.nodes[n] === (Object.values(j.nodes).includes('bus') ? 'bus' : '0')),
  );
  const jumper = parts.find(
    (p) => p.kind === 'Connector' && p.nodes.length === 2 && p.nodes.includes(h) && !p.nodes.includes(l),
  );
  const mid = jumper?.nodes.find((n) => n !== h);
  const term = parts.find(
    (p) =>
      p.kind === 'R' &&
      p.nodes.length === 2 &&
      p.nodes.includes(l) &&
      mid &&
      p.nodes.includes(mid) &&
      p.si === 120,
  );
  if (
    !port ||
    !jumper ||
    !mid ||
    !term ||
    j.nodes[mid] ||
    !j.netlist.includes('Rterm hi lo 60') ||
    g.nets.some((t) => t.ground && [h, l, mid].includes(t.id))
  )
    return [];
  const devices = {
    ...j.devices,
    [coil.id]: 'rcoilp',
    [port.id]: 'rjackp',
    [jumper.id]: 'rstrap',
    [term.id]: 'rterm',
  };
  const nodes = { ...j.nodes, [h]: 'hp', [l]: 'lp', [mid]: 'jumper' };
  const extra = [
    'RcoilP hi hp 0.01',
    'RcoilN lo lp 0.01',
    'RjackP hp farp 0.05',
    'RjackN lp farn 0.05',
    'Rfar farp farn 120',
    'Rterm jumper lp 120',
  ];
  for (const [k, n] of [h, l].entries()) {
    const tip = parts.find((p) => p.kind === 'Connector' && p.nodes.length === 1 && p.nodes[0] === n);
    if (tip) {
      devices[tip.id] = 'rtip' + k;
      extra.push(
        'Rtip' + k + ' ' + nodes[n] + ' tip' + k + ' 0.05',
        'Cprobe' + k + ' tip' + k + ' bus 10p',
        'Rprobe' + k + ' tip' + k + ' bus 10meg',
      );
    }
  }
  return [0.05, 1e12].map((r) => ({
    ...j,
    devices,
    nodes,
    refs: Object.keys(devices),
    diagnostic: true,
    scenario: 'CAN 终端 · ' + (r < 1 ? '接入' : '断开'),
    probe: 'v(farp)',
    netlist: j.netlist.replace('Rterm hi lo 60', [...extra, 'Rstrap hp jumper ' + r].join('\n')),
    assumption:
      j.assumption.replace('60 Ω/50 pF', '远端 120 Ω/50 pF') +
      ' · 增加实板终端与接口。假设绕组 1–4、2–3，各取 DCR 上限 10 mΩ，未验证绕组顺序、磁耦合及频率特性。接触 50 mΩ，存在单针时附加 10 MΩ/10 pF 探头。https://xonstorage.z8.web.core.windows.net/pdf/prodtechnology_pcaq9070mw301_apr22_xonlink.pdf',
  }));
}
export function verifyRS(
  job: SimulationJob,
  p: Plot,
): { status: 'PASS' | 'FAIL' | 'UNKNOWN'; checked: number } | undefined {
  if (!job.scenario?.startsWith('RS485 · ')) return;
  const send = job.scenario.endsWith('发送');
  for (let i = 0; i < 4; i++) {
    const k = p.x.findIndex((t) => t >= (1 + 2 * i) * 1e-6 && t < (1.2 + 2 * i) * 1e-6);
    const v = (n: string) => p.traces.find((t) => t.name === 'v(' + n + ')')?.y[k] ?? NaN;
    const s = i % 2 ? 1 : -1;
    if (
      p.warnings.length ||
      k < 0 ||
      !['rx', 'ea', 'eb', 'a', 'b', 'en', 'vcc'].every((n) => Number.isFinite(v(n)))
    )
      return { status: 'UNKNOWN', checked: i };
    if (
      v('en') > 1 !== send ||
      (v('ea') - v('eb')) * s < 0.5 ||
      (v('a') - v('b')) * s < 0.5 ||
      (!send && (v('rx') - 0.5 * v('vcc')) * s < 1)
    )
      return { status: 'FAIL', checked: i + 1 };
  }
  return { status: 'PASS', checked: 4 };
}
