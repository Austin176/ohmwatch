// SPDX-License-Identifier: AGPL-3.0-only
import { limitedNgspice } from './spiceMemory.ts';
import init from '@o.z/ngspice-wasm';
import type { Plot, Trace } from './spice.ts';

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
  return { x, traces, warnings: log };
}
