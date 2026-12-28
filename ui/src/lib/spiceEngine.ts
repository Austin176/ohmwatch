// SPDX-License-Identifier: AGPL-3.0-only
import { limitedNgspice } from './spiceMemory.ts';
import init from '@o.z/ngspice-wasm';
import { analysisNumbers, type Plot, type Trace } from './spice.ts';

// ngspice can return a finite sample for an isolated ideal current source.
// Only reduce flat, linear decks here. A model or subcircuit can provide a
// DC return path that is invisible in its top-level terminal list.
export function verifyDc(input: string, plot: Pick<Plot, 'traces' | 'x'>) {
  if (!/^\s*\.(?:op|dc)\b/im.test(input)) return;
  const links = new Map<string, string[]>();
  const branches = [];
  const currents = new Map(plot.traces.map(t => [t.name.toLowerCase(), t.y]));
  const sweep = /^\s*\.dc\s+(\S+)/im.exec(input)?.[1].toLowerCase();
  for (const raw of input.split(/\r?\n/).slice(1)) {
    const line = raw.trim().toLowerCase();
    if (!line || line.startsWith('*') || line.startsWith('.')) continue;
    const [ref, a, b, value, dcValue] = line.split(/\s+/);
    const kind = ref[0];
    if (!'rclvi'.includes(kind) || !a || !b) return;
    if (kind === 'c') continue;
    if (kind !== 'i') {
      for (const [from, to] of [[a, b], [b, a]]) {
        if (!links.has(from)) links.set(from, []);
        links.get(from)!.push(to);
      }
    }
    const name = kind === 'r' ? `i(@${ref}[i])` : kind === 'i' ? `i(@${ref}[current])` : `i(${ref})`;
    const measured = currents.get(name);
    const [nominal] = analysisNumbers([value === 'dc' ? dcValue : value]);
    branches.push({ ref, kind, a, b, nominal, measured });
  }
  if (!branches.length) return;
  const reachable = new Set(['0']);
  for (const node of reachable) for (const peer of links.get(node) ?? []) reachable.add(peer);
  if (branches.some(({ a, b }) => !reachable.has(a) || !reachable.has(b))) throw Error('DC 回路缺失或节点悬浮');
  const voltage = (node: string, i: number) => node === '0' ? 0 : currents.get(`v(${node})`)?.[i] ?? NaN;
  for (let i = 0; i < (plot.x.length || 1); i++) {
    const nodes = new Map<string, { sum: number; scale: number }>();
    for (const { ref, kind, a, b, nominal, measured } of branches) {
      const value = sweep === ref ? plot.x[i] : nominal;
      const derived = kind === 'r' ? (voltage(a, i) - voltage(b, i)) / value : kind === 'i' ? value : NaN;
      const current = measured ? measured[i] : derived;
      if (!Number.isFinite(current)) throw Error('DC 支路电流缺失，无法核实 KCL');
      if (Number.isFinite(derived) && Math.abs(current - derived) > 1e-9 + 1e-5 * Math.abs(current))
        throw Error('KCL 支路电流与电压不符 ' + ref);
      for (const node of [a, b]) {
        const balance = nodes.get(node) ?? { sum: 0, scale: 0 };
        balance.sum += node === a ? current : -current;
        balance.scale += Math.abs(current);
        nodes.set(node, balance);
      }
    }
    for (const [node, { sum, scale }] of nodes) {
      if (Math.abs(sum) > 1e-9 + 1e-5 * scale) throw Error(`KCL 节点 ${node} 电流残差 ${sum} A`);
    }
  }
}

export async function simulate(input: string, pspice = false): Promise<Plot> {
  const log: string[] = [];
  function record(s: string) {
    if (
      log.length < 40 &&
      /error|warning|failed|singular|abort|invalid|too small/i.test(s) &&
      !s.includes('spinit')
    )
      log.push(s);
  }
  if (input.length > 8_000_000) throw Error('网表超过 800 万字符限制');
  const compiled = await limitedNgspice(init);
  const m = await init({
    noInitialRun: true,
    print: record,
    printErr: record,
    instantiateWasm(imports: WebAssembly.Imports, receive: (instance: WebAssembly.Instance) => void) {
      receive(new WebAssembly.Instance(compiled, imports));
    },
  });
  if (pspice) m.FS.writeFile('/.spiceinit', 'set ngbehavior=psa\n');
  m.FS.writeFile('/in.cir', input);
  // This Emscripten build exports _main but not callMain. argv uses wasm32 pointers.
  const args = ['ngspice', '-b', '-r', '/raw', '/in.cir'];
  const argv = m.stackAlloc((args.length + 1) * 4);
  args.forEach((arg, i) => {
    const ptr = m.stackAlloc(arg.length + 1);
    m.stringToUTF8(arg, ptr, arg.length + 1);
    m.setValue(argv + 4 * i, ptr, 'i32');
  });
  m.setValue(argv + 4 * args.length, 0, 'i32');
  let status;
  try {
    status = m._main(args.length, argv);
  } catch (e) {
    status = (e as { status?: number })?.status;
  }
  if (status !== 0 || log.some((s) => /singular|error|abort|unrecognized|too small/i.test(s)))
    throw Error(log.join('\n') || 'ngspice failed');
  if (m.FS.stat('/raw').size > 24e6) throw Error('Too many samples');
  const raw: string = m.FS.readFile('/raw', { encoding: 'utf8' });
  const [header, data] = raw.split('Values:\n');
  const count = Number(/No. Points:\s+(\d+)/.exec(header)?.[1]);
  const vars = header
    .split('Variables:\n')[1]
    ?.trim()
    .split('\n')
    .map((l) => l.trim().split(/\s+/));
  const ac = header.includes('Flags: complex');
  const op = header.includes('Plotname: Operating Point');
  if (!count || !vars?.length || !data || count * vars.length > 500000)
    throw Error('Missing or excessive samples');
  const x: number[] = [];
  const traces: Trace[] = [];
  const values = data.trim().split(/\s+/);
  let pos = 0;
  for (let i = 0; i < count; i++) {
    if (Number(values[pos++]) !== i) throw Error('Incomplete output');
    let j = 0;
    for (const [idx, name, type] of vars) {
      const [re, im] = values[pos++].split(',').map(Number);
      if (!Number.isFinite(re)) throw Error('Invalid sample');
      if (!op && idx === '0') {
        x.push(re);
        continue;
      }
      const unit = type === 'current' ? 'A' : 'V';
      function push(label: string, u: string, v: number) {
        if (!Number.isFinite(v)) throw Error('Invalid sample');
        (traces[j++] ??= { name: label, unit: u, y: [] }).y.push(v);
      }
      if (ac) {
        push(name, 'dB' + unit, 20 * Math.log10(Math.max(1e-15, Math.hypot(re, im))));
        push('∠' + name, '°', (Math.atan2(im, re) * 180) / Math.PI);
      } else push(name, unit, re);
    }
  }
  if (!traces.length) throw Error('No traces');
  verifyDc(input, { x, traces });
  return { x, traces, warnings: log };
}
