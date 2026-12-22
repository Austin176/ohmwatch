// SPDX-License-Identifier: AGPL-3.0-only
import type { Part, parseModels } from './edaCircuit.ts';
import { originalModel, type Binding } from './originalCircuit.ts';

export type CatalogHit = {
  partNumber: string;
  lcscId?: string;
  manufacturer?: string;
  packageName?: string;
  description?: string;
  datasheetUrl?: string;
};
export type Advice = Binding & { reason: string };

export function publicPart(p: Pick<Part, 'lcscId' | 'partNumber'>) {
  const code = p.lcscId?.trim().toUpperCase();
  const pn = p.partNumber?.trim();
  return {
    lcscId: code && /^C\d+$/.test(code) && !/^C99\d{6,}$/.test(code) ? code : undefined,
    partNumber: pn && /^[\w][\w.+(),/-]{0,95}$/.test(pn) ? pn : undefined,
  };
}
export function matchesPart(p: Part, hit: CatalogHit) {
  const q = publicPart(p);
  return (
    !!(q.lcscId || q.partNumber) &&
    (!q.lcscId || q.lcscId === hit.lcscId?.trim().toUpperCase()) &&
    (!p.partNumber?.trim() || q.partNumber?.toUpperCase() === hit.partNumber.trim().toUpperCase())
  );
}
export function adviceInput(p: Part, lib: ReturnType<typeof parseModels>, hit?: CatalogHit) {
  return {
    ...publicPart(p),
    value: p.value,
    footprint: p.footprint,
    pins: p.pins?.filter((q) => q.net?.trim() && q.number).map((q) => ({ number: q.number, name: q.name ?? '' })),
    models: Array.from(lib, ([name, m]) => ({ name, ports: m.pins })),
    catalog:
      hit && matchesPart(p, hit)
        ? {
            partNumber: hit.partNumber,
            manufacturer: hit.manufacturer,
            packageName: hit.packageName,
            description: hit.description?.slice(0, 512),
          }
        : undefined,
  };
}
export function suggestedBinding(
  p: Part,
  lib: ReturnType<typeof parseModels>,
  { kind, pins }: Advice,
): Binding | undefined {
  // Check connectivity with the same validator as manual entry. Never supply a guessed SI value.
  if (originalModel(p, lib, { binding: { kind, pins, value: '1' } })) return { kind, pins };
}
