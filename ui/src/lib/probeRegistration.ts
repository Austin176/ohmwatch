import type { GerberFlash } from '../../../src/gerber/gerberParser.ts';
import type { ScanRecord } from '../types/workbench.ts';
import type { Target } from './companion.ts';

type Board = NonNullable<ScanRecord['snapshot']>;

// Visual registration only. Require the same layer and coordinate frame, no inferred
// rotation/translation, and unique pad and flash centers at micrometre resolution.
export function registerFlashes(board: Board, layer: number, flashes: GerberFlash[]) {
  const matches = new Map<GerberFlash, Target>();
  if (board.boards?.length || board.uncertainDesignators?.length || board.uncertainPinKeys?.length) return matches;
  const pads = board.pcbPads?.filter(p => p.layer === layer) ?? [];
  if (pads.length < 3) return matches;
  const key = (x: number, y: number) => Math.round(x * 1000) + ':' + Math.round(y * 1000);
  const byCenter = new Map<string, GerberFlash | null>();
  for (const flash of flashes) {
    const center = key(flash.xMm, flash.yMm);
    byCenter.set(center, byCenter.has(center) || flash.polarity !== 'dark' ? null : flash);
  }
  const used = new Set<GerberFlash>();
  for (const p of pads) {
    const flash = byCenter.get(key(p.xMil * .0254, p.yMil * .0254));
    if (!flash) continue;
    if (used.has(flash)) {
      matches.delete(flash);
      continue;
    }
    used.add(flash);
    if (flash.netName && flash.netName !== p.net) continue;
    matches.set(flash, { designator: p.designator, pin: p.pinNumber, net: p.net });
  }
  if (matches.size < 3 || matches.size < .95 * pads.length) matches.clear();
  return matches;
}
