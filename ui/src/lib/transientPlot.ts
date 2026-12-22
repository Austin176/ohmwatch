// SPDX-License-Identifier: AGPL-3.0-only
import type { Plot } from './spice.ts';
export interface TransientInput {
  input: string;
  nominal: number;
  stepUs: number;
  endUs: number;
}

export function summarizeTransient(plot: Plot, { endUs, stepUs, nominal }: TransientInput) {
  const { x, traces, warnings } = plot;
  const y = traces.find((t) => t.name === 'v(out)')?.y;
  if (
    !y ||
    x.length !== y.length ||
    !x.length ||
    Math.abs(x[x.length - 1] * 1e6 - endUs) > 1e-4 ||
    warnings.length
  )
    throw Error('模型输出不完整或有警告 · ' + warnings.join(' '));
  let min = Infinity,
    max = -Infinity,
    peak = -Infinity,
    pre = 0,
    settled = 0,
    loaded = 0;
  for (let i = 0; i < x.length; i++) {
    if (!Number.isFinite(y[i]) || !Number.isFinite(x[i]) || (i > 0 && x[i] <= x[i - 1])) throw Error('无效采样');
    const t = x[i] * 1e6 - stepUs;
    if (t < 0) peak = Math.max(peak, y[i]);
    if (t >= -50 && t < 0) pre++;
    if (t >= 0) {
      min = Math.min(min, y[i]);
      max = Math.max(max, y[i]);
    }
    if (t >= 50 && t < 100) loaded++;
    if (t >= 200) settled++;
  }
  if (!pre || !loaded || !settled || y[0] > nominal * 0.1) throw Error('启动或负载阶段缺失');
  return { samples: x.length, peak, min, max, last: y[y.length - 1], plot: thinPlot(plot, y) };
}

export function thinPlot({ x, traces, warnings }: Plot, y: number[]): Plot {
  // Thin only for display. Keep local extrema in time order.
  const ids = [0];
  const stride = Math.ceil(x.length / 4000);
  for (let i = 1; i < x.length - 1; i += stride) {
    let a = i,
      b = i;
    for (let k = i + 1; k < Math.min(x.length - 1, i + stride); k++) {
      if (y[k] < y[a]) a = k;
      if (y[k] > y[b]) b = k;
    }
    ids.push(Math.min(a, b));
    if (a !== b) ids.push(Math.max(a, b));
  }
  ids.push(x.length - 1);
  return { x: ids.map((i) => x[i]), warnings, traces: traces.map((s) => ({ ...s, y: ids.map((i) => s.y[i]) })) };
}
