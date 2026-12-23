// SPDX-License-Identifier: AGPL-3.0-only
import type { Plot } from './spice.ts';
export function vector(plot: Plot, name: string) {
  const traces = plot.traces.filter((t) => t.name === name);
  const y = traces[0]?.y;
  if (
    plot.warnings.length ||
    traces.length !== 1 ||
    !y ||
    y.length !== (plot.x.length || 1) ||
    !y.every(Number.isFinite) ||
    !plot.x.every(Number.isFinite)
  )
    throw Error('缺波形或异常数据 ' + name);
  return y;
}
export function close(a: number, b: number) {
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a - b) > 1e-11 + 1e-5 * Math.abs(b))
    throw Error('解析值与仿真不符 ' + a + ' / ' + b);
}
