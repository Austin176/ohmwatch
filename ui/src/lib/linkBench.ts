// SPDX-License-Identifier: AGPL-3.0-only
import type { UniversalGraph, GraphModule, GraphPart } from './universalGraph.ts';
import type { SimulationJob } from './universalSimulation.ts';
import { portBench } from './portBench.ts';
import { deck } from './spice.ts';
const gd = 'https://www.gd32mcu.com/data/documents/userManual/GD32F4xx_User_Manual_Rev2.7.pdf';
const jumper = 'https://jingrongdz.com/Uploads/Temp/download/61b187650d261.pdf';
const frc =
  'https://xonstorage.z8.web.core.windows.net/pdf/fojanelectronics_frc0603f2002ts_apr22_xonlink.pdf';
const pin = (p: GraphPart, no: string) => p.endpoints.find((e) => e.number === no);
const valid = (p: GraphPart) => p.fitted && !p.issues.length;
const chip = (p: GraphPart) =>
  valid(p) &&
  p.partNumber === 'GD32F407VET6' &&
  p.footprint === 'LQFP-100(14x14)' &&
  /^GigaDevice\b/.test(p.manufacturer ?? '');
const link = (p: GraphPart) =>
  valid(p) &&
  p.kind === 'R' &&
  p.si === 0 &&
  p.nodes.length === 2 &&
  p.nodes.every(Boolean) &&
  p.nodes[0] !== p.nodes[1] &&
  pin(p, '1') &&
  pin(p, '2');
export function linkBench(
  g: UniversalGraph,
  m: GraphModule,
  cfg: { voltage?: number; loadOhms?: number; currentA?: number } = {},
): SimulationJob[] {
  if (
    !['Boot strap', 'Boundary'].includes(m.type) ||
    cfg.voltage !== undefined ||
    cfg.currentA !== undefined ||
    cfg.loadOhms !== undefined
  )
    return [];
  const main = g.parts.find((p) => p.id === m.refs[0]);
  if (!main) return [];
  const connected = (a: string, b: string) =>
    g.parts.filter((p) => valid(p) && p.nodes.includes(a) && p.nodes.includes(b) && p.nodes.length === 2);
  const ground = (n: string) => g.nets.some((t) => t.id === n && t.ground);
  const jobs: SimulationJob[] = [];
  if (m.type === 'Boot strap' && chip(main) && pin(main, '94')?.name === 'BOOT0') {
    const boot = pin(main, '94')!.node;
    const pull = g.parts.find(
      (p) =>
        m.refs.includes(p.id) &&
        valid(p) &&
        p.kind === 'R' &&
        p.si! > 0 &&
        p.nodes.includes(boot) &&
        p.nodes.some(ground),
    );
    const rails = new Set(main.endpoints.filter((e) => e.name === 'VDD' && e.node).map((e) => e.node));
    const headers = g.parts.filter(
      (p) =>
        valid(p) &&
        p.kind === 'Connector' &&
        p.nodes.length === 2 &&
        p.nodes.includes(boot) &&
        p.nodes.some((n) => rails.has(n)),
    );
    const ret = pull?.nodes.find(ground);
    if (
      !pull ||
      !ret ||
      !main.endpoints.some((e) => e.name === 'VSS' && e.node === ret) ||
      headers.length !== 1 ||
      !boot ||
      ground(boot)
    )
      return [];
    const h = headers[0],
      rail = h.nodes.find((n) => rails.has(n))!;
    if (rail === boot || ground(rail)) return [];
    for (const closed of [false, true])
      for (const drive of [false, true]) {
        const lines = [
          'Vtest rail 0 3.3',
          'Rheader rail boot ' + (closed ? 0.05 : 1e12),
          'Rdown boot 0 ' + pull.si,
          'Cin boot 0 5p',
          'Rin boot 0 1e7',
          'Vpeer src 0 ' + (drive ? 3.3 : 0),
          'Rpeer src boot ' + (drive ? 50 : 1e12),
        ];
        jobs.push({
          moduleId: m.id,
          mode: 'op',
          scenario: 'BOOT0 ' + (closed ? '短接' : '断开') + (drive ? ' 外部拉高' : ' 外部高阻'),
          refs: [main.id, pull.id, h.id],
          devices: { [main.id]: 'rin', [pull.id]: 'rdown', [h.id]: 'rheader' },
          nodes: { [rail]: 'rail', [ret]: '0', [boot]: 'boot' },
          probe: 'v(boot)',
          netlist: deck(lines.join('\n'), 'op', ''),
          assumption:
            gd +
            ' · 94 脚 BOOT0 低选主闪存，高时另需 BOOT1。按实际下拉和两针跳帽，假设 3.3 V，输入 10 MΩ，外部高驱动 50 Ω，闭合 50 mΩ。不验证固件与复位采样。',
        });
      }
  }
  if (m.type === 'Boundary' && link(main)) {
    if (
      main.partNumber === '0603WAF0000T5E' &&
      main.footprint === '0603' &&
      /^UNI-ROYAL/.test(main.manufacturer ?? '')
    ) {
      for (const p of g.parts.filter(chip)) {
        for (const [num, role] of [
          ['72', 'SWDIO'],
          ['76', 'SWCLK'],
        ]) {
          const ep = pin(p, num);
          if (!ep?.name?.includes(role) || !main.nodes.includes(ep.node)) continue;
          const port = main.nodes.find((n) => n !== ep.node)!;
          const hs = g.parts.filter(
            (q) => valid(q) && q.kind === 'Connector' && q.nodes.includes(port) && q.nodes.some(ground),
          );
          const h = hs[0],
            ret = h?.nodes.find(ground);
          if (
            hs.length !== 1 ||
            !ret ||
            ground(port) ||
            ground(ep.node) ||
            !p.endpoints.some((e) => e.name === 'VSS' && e.node === ret)
          )
            continue;
          const pulls = g.parts.filter(
            (q) =>
              valid(q) &&
              q.nodes.includes(port) &&
              q.kind === 'R' &&
              q.si! > 0 &&
              q.nodes.some((n) => p.endpoints.some((e) => e.name === 'VDD' && e.node === n)),
          );
          if (pulls.length > 1) continue;
          const pull = pulls[0],
            rail = pull?.nodes.find((n) => n !== port);
          const nodes: Record<string, string> = { [ret]: '0', [port]: 'jack', [ep.node]: 'io' };
          const devices: Record<string, string> = { [main.id]: 'rlink', [p.id]: 'cin', [h.id]: 'rcontact' };
          const lines = [
            'Vtest src 0 PULSE(0 3.3 20n 2n 2n 200n 400n)',
            'Rsrc src tip 50',
            'Rcontact tip jack 0.05',
            'Rlink jack io 0.05',
            'Cin io 0 10p',
          ];
          if (rail) {
            nodes[rail] = 'rail';
            devices[pull.id] = 'rpull';
            lines.push('Vrail rail 0 3.3', 'Rpull rail jack ' + pull.si);
          }
          jobs.push({
            moduleId: m.id,
            mode: 'tran',
            scenario: role + ' 接口阶跃',
            refs: Object.keys(devices),
            devices,
            nodes,
            probe: 'v(io)',
            netlist: deck(lines.join('\n'), 'tran', '0.1n 400n'),
            assumption:
              jumper +
              ' · ' +
              gd +
              ' · 实际接口到 ' +
              p.id +
              ' 脚 ' +
              num +
              '，跳线取系列上界 50 mΩ，外部 3.3 V、50 Ω，接点 50 mΩ、芯片高阻 10 pF 均为假设，仅输入方向。',
          });
        }
      }
    }
    const fojan = (t: GraphPart) =>
      link(t) &&
      /^FOJAN/.test(t.manufacturer ?? '') &&
      ((t.partNumber === 'FRC0201P000 TS' && t.footprint === '0201') ||
        (t.partNumber === 'FRC0402F0000TS' && t.footprint === '0402'));
    if (fojan(main))
      for (const peer of g.parts.filter((q) => q !== main && fojan(q))) {
        const mid = peer.nodes.find((n) => main.nodes.includes(n));
        if (!mid) continue;
        const a = main.nodes.find((n) => n !== mid)!,
          b = peer.nodes.find((n) => n !== mid)!;
        if (a === b || [a, b, mid].some(ground)) continue;
        const tips = [a, b].map((n) =>
          g.parts.filter(
            (q) => valid(q) && q.kind === 'Test point' && q.nodes.length === 1 && q.nodes[0] === n,
          ),
        );
        if (tips.some((t) => t.length !== 1)) continue;
        const [x, y] = tips.map((t) => t[0]);
        const lines = [
          'Vtest src 0 AC 1',
          'Rsource src first 50',
          'Rtip first a 0.05',
          'Rone a mid 0.05',
          'Rtwo mid b 0.05',
          'Rend b recv 0.05',
          'Rload recv 0 50',
        ];
        const nodes: Record<string, string> = { [a]: 'a', [b]: 'b', [mid]: 'mid' };
        const devices: Record<string, string> = {
          [x.id]: 'rtip',
          [y.id]: 'rend',
          [main.id]: 'rone',
          [peer.id]: 'rtwo',
        };
        const grounds = g.nets.filter(
          (n) => n.ground && [a, b, mid].some((t) => connected(n.id, t).some((p) => p.kind === 'C')),
        );
        if (grounds.length !== 1) continue;
        const gnd = grounds[0].id;
        nodes[gnd] = '0';
        for (const [u, v] of [
          [mid, a],
          [mid, b],
          [a, gnd],
          [b, gnd],
          [mid, gnd],
        ])
          for (const q of connected(u, v)) {
            if (!['R', 'C'].includes(q.kind) || !q.si || q.si <= 0 || devices[q.id]) continue;
            const key = q.kind + Object.keys(devices).length;
            devices[q.id] = key.toLowerCase();
            lines.push(key + ' ' + nodes[u] + ' ' + nodes[v] + ' ' + q.si);
          }
        jobs.push({
          moduleId: m.id,
          mode: 'ac',
          scenario: '双探针通路 ' + x.id + ' → ' + y.id,
          refs: Object.keys(devices),
          devices,
          nodes,
          probe: 'v(recv)',
          netlist: deck(lines.join('\n'), 'ac', '20 100 1meg'),
          assumption:
            frc +
            ' · 两只 FRC 串接，采用 50 mΩ 边界，实接并联 RC。假设夹具触点各 50 mΩ、两端 50 Ω、芯片高阻。仅低频传递，未建模射频寄生或天线。',
        });
      }
  }
  return jobs.length ? [...jobs, ...portBench(g, m, cfg)] : [];
}
