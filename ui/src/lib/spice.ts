// SPDX-License-Identifier: AGPL-3.0-only
import type { ScanRecord } from '../types/workbench.ts';

type Part = NonNullable<NonNullable<ScanRecord['snapshot']>['components']>[number];
export type Analysis = 'op' | 'tran' | 'ac' | 'dc';
export type Trace = { name: string; unit: string; y: number[] };
export type Plot = { x: number[]; traces: Trace[]; warnings: string[] };

export function passive(part: Part) {
  const data = passiveComponent(part);
  if (!data || data.labels.some((n) => !/^[a-z0-9_+-]+$/i.test(n))) return;
  return [part.designator, ...data.labels, data.value].join(' ');
}

export function passiveComponent(part: Part) {
  const { designator: id, pins } = part;
  if (!/^[RCL]\d+$/i.test(id) || pins?.length !== 2) return;
  const nets = [...pins]
    .sort((a, b) => a.number.localeCompare(b.number))
    .map((p) => (/^gnd$/i.test(p.net) ? '0' : p.net));
  if (nets.some((n) => !n?.trim()) || nets[0].toLowerCase() === nets[1].toLowerCase())
    return;
  const units: Record<string, string> = { R: '(?:Ω|ohms?|R)', C: 'F', L: 'H' };
  const unit = units[id[0].toUpperCase()];
  const value = part.value
    ?.trim()
    .replace(/[μµ]/g, 'u')
    .replace(new RegExp(unit + '$', 'i'), '')
    .trim()
    .replace(/^(\d+)([pnumkKMG])(\d+)$/, '$1.$3$2')
    .replace(id[0].toUpperCase() === 'R' ? /^(\d+)[Rr](\d+)$/ : /^$/, '$1.$2');
  if (!value || !/^(?:\d+\.?\d*|\.\d+)(?:[pnumkKgG]|Meg|meg|M)?$/.test(value) || !parseFloat(value)) return;
  return { labels: nets, value: value.replace(/M$/, 'Meg') };
}

export function analysisNumbers(tokens: string[]) {
  const scale: Record<string, number> = { p: 1e-12, n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, meg: 1e6, g: 1e9 };
  return tokens.map((s) => {
    const match = /^(-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(meg|[pnumkg])?$/i.exec(s);
    return match ? Number(match[1]) * (scale[match[2]?.toLowerCase()] ?? 1) : NaN;
  });
}

export function deck(text: string, mode: Analysis, params: string) {
  const lines = text
    .trim()
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('*'));
  if (!lines.length || lines.length > 500 || text.length > 12000) throw Error('Expected 1–500 lines');
  for (const line of lines) {
    if (/^Sinject n\d+ 0 ctl 0 loadfault$/.test(line) || line === '.model loadfault SW(Ron=10 Roff=1e12 Vt=0.5 Vh=0.01)') continue;
    if (/^B\w+ reg\w+ 0 V=\(v\(n\d+,0\)>1\)\*max\(0,min\(v\(n\d+,0\)-(?:0|0\.2),(?:1\.8|3\.3|0\.6\+1000\*\(0\.6-v\(n\d+,0\)\))\)\)$/.test(line)) continue;
    if (
      !/^(?:[RCLVIDQMEGFHKX]\w* |\.subckt +[\w.-]+(?: +\w+)+$|\.ends$|\.model +\w+ +(?:D|NPN|PNP|NMOS|PMOS)\b)/i.test(
        line.replace(/\t/g, ' '),
      ) ||
      !/^[\w.+(),= \t-]+$/.test(line)
    )
      throw Error('Unsupported SPICE line: ' + line);
  }
  if (!lines.some((l) => /^[VI]/i.test(l)) || !lines.some((l) => /^[^.]\S*\s+(?:\S+\s+)?0\s/.test(l)))
    throw Error('Missing source or ground (0)');
  if (mode === 'ac' && !lines.some((l) => /^[VI].*\sAC\s+/i.test(l)))
    throw Error('Missing AC excitation (e.g. V1 in 0 AC 1)');
  const tokens = mode === 'op' ? [] : params.trim().split(/\s+/);
  const nums = analysisNumbers(tokens.slice(mode === 'dc' ? 1 : 0));
  const [a, b, c] = nums;
  if (
    !nums.every(Number.isFinite) ||
    (mode === 'tran' && !(nums.length === 2 && a > 0 && b >= a && b / a <= 10000)) ||
    (mode === 'ac' &&
      !(
        nums.length === 3 &&
        Number.isInteger(a) &&
        a > 0 &&
        b > 0 &&
        c > b &&
        a <= 1000 &&
        a * Math.log10(c / b) <= 10000
      )) ||
    (mode === 'dc' &&
      !(nums.length === 3 && /^[VIR]\w*$/i.test(tokens[0]) && (b - a) / c >= 1 && (b - a) / c <= 10000))
  ) {
    throw Error('Invalid analysis parameters (max 10000 steps)');
  }
  return [
    'OhmWatch',
    ...lines,
    '.options filetype=ascii' + (mode === 'ac' ? '' : ' savecurrents'),
    '.' + mode + (mode === 'ac' ? ' dec' : '') + ' ' + tokens.join(' '),
    '.end',
    '',
  ].join('\n');
}

