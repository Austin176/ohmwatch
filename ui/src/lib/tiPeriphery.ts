// SPDX-License-Identifier: AGPL-3.0-only
import type { UniversalGraph, GraphPart } from './universalGraph.ts';

export type TiNetwork = { cout: number; buck?: { l: number; top: number; bottom: number; feed: number } };
// Use complete, unambiguous branches only. Preserve an absent feed-forward capacitor.
export function tiPeriphery(graph: UniversalGraph, u: GraphPart): TiNetwork | undefined {
  if (!u.fitted || !['TPS62825DMQR', 'TLV75518PDBVR'].includes(u.partNumber?.toUpperCase() ?? '')) return;
  const pin = (name: string, num: string) => {
    const at = u.pins?.findIndex((p) => p.name === name && p.number === num) ?? -1;
    return u.nodes[at];
  };
  const buck = u.partNumber?.toUpperCase() === 'TPS62825DMQR';
  const g = pin('GND', buck ? '4' : '2');
  if (!g || !pin(buck ? 'VIN' : 'IN', buck ? '6' : '1') || !pin('EN', buck ? '1' : '3')) return;
  const branch = (kind: string, a: string, b?: string) =>
    graph.parts.filter(
      (p) =>
        p.fitted &&
        p.kind === kind &&
        p.nodes.length === 2 &&
        p.nodes.includes(a) &&
        (!b || p.nodes.includes(b)),
    );
  const sum = (ps: GraphPart[]) => ps.reduce((s, p) => s + (p.si ?? NaN), 0);
  const sw = pin('SW', '5');
  const ls = branch('L', sw);
  const out = buck ? ls[0]?.nodes.find((n) => n !== sw) : pin('OUT', '5');
  if (!out || out === g) return;
  const cout = sum(branch('C', out, g));
  if (!(cout > 0)) return;
  if (!buck) return { cout };
  const fb = pin('FB', '3');
  if (!fb || !sw || new Set([g, sw, out, fb]).size !== 4 || ls.length !== 1 || !ls[0].si) return;
  const high = branch('R', out, fb),
    low = branch('R', fb, g),
    caps = branch('C', out, fb);
  if (high.length !== 1 || low.length !== 1 || !high[0].si || !low[0].si || !Number.isFinite(sum(caps)))
    return;
  if (
    graph.parts.some(
      (p) => p.fitted && p !== u && p.nodes.includes(fb) && ![...high, ...low, ...caps].includes(p),
    )
  )
    return;
  return { cout, buck: { l: ls[0].si, top: high[0].si, bottom: low[0].si, feed: sum(caps) } };
}
