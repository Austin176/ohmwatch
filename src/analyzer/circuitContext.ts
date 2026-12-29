// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { matchDatasheetProfile } from '../datasheet/profileLoader.ts';
import type { DatasheetConstraintProfile } from '../datasheet/types.ts';
import type { BoardPolicy } from '../policy/boardPolicy.ts';
import { formatCompLabel, isCapacitor, isConnectorPlacement, isLed, isPopulated, isIcOrActive, isInductorOrBead, isPopulatedResistor, isResistor } from './componentClassifiers.ts';
import { GROUND_NET_RE, supplyPinPattern, isPositivePowerRailNet, parsePotentialFromNetName, parseResistanceOhms, parseResistorTolerancePct, parseVoltageFromNetName } from './netParsers.ts';
import type { FactSource } from './ruleContract.ts';
import type { DerivedRailTelemetry } from './types.ts';

export interface ResolvedRailVoltage {
  net: string;
  nomV: number;
  minV: number;
  maxV: number;
  source: FactSource;
  basis: string;
  conflict?: string;
}

export interface SeriesPeer {
  comp: ProjectComponent;
  viaNet: string;
  viaSeriesOhms: number;
}

export function hasNonGroundReference(c: ProjectComponent): boolean {
  return c.pins.some(p => /^(?:[APDS]?GND|VSS)\d*$/i.test(p.name.trim()) && !!p.net.trim() && !GROUND_NET_RE.test(p.net.trim()));
}

// A pad assignment contradicts a schematic open. It does not prove copper continuity.
export function assignedPadNet(snapshot: ProjectSnapshot, c: ProjectComponent, pin: string): string | undefined {
  const des = c.designator.trim().toUpperCase();
  if (!des || des.includes('?') || !pin.trim() || !snapshot.pcbPads?.length) return;
  const pads = snapshot.pcbPads.filter(p => p.designator.trim().toUpperCase() === des &&
    p.pinNumber.trim().toUpperCase() === pin.trim().toUpperCase());
  if (!pads.length || pads.some(p => p.uniqueId && c.uniqueId && p.uniqueId !== c.uniqueId)) return;
  if (snapshot.components.some(other => other !== c && other.designator.trim().toUpperCase() === des &&
      (!c.uniqueId || other.uniqueId !== c.uniqueId))) return;
  const nets = new Set(pads.map(p => p.net?.trim()));
  const net = pads[0].net?.trim();
  if (nets.size === 1 && net && !/^(?:NC|N\/C|NO[_ ]?NET|UNCONNECTED)$/i.test(net)) return net;
}

export interface CircuitContext {
  readonly netToComponents: Map<string, ProjectComponent[]>;
  readonly resolvedRails: Map<string, ResolvedRailVoltage>;
  readonly railConflicts: Array<{ net: string; details: string }>;
  isRailCandidate(netName: string): boolean;
  resolveNetVoltage(netName: string): number | null;
  resolveNetVoltageSpec(netName: string): ResolvedRailVoltage | null;
  dividerPotentials?: ReadonlyMap<string, ResolvedRailVoltage>;
  resolveNetPotential(netName: string): number | null;
  findConnectedPeersThroughSeries(netName: string, maxSeriesOhms?: number): SeriesPeer[];
  getDerivedRailTelemetry(): DerivedRailTelemetry[];
}

export const INCOMPLETE_PIN_WARNING = 'Incomplete pin data: ';

export function normalizeComponentPins(snapshot: ProjectSnapshot): ProjectSnapshot {
  const valid = (pin: ProjectComponent['pins'][number]) => pin &&
    typeof pin.number === 'string' && typeof pin.name === 'string' && typeof pin.net === 'string';
  const warnings: string[] = [];
  let components: ProjectComponent[] | undefined;
  for (const [index, c] of snapshot.components.entries()) {
    if (Array.isArray(c.pins)) {
      let complete = true;
      for (const pin of c.pins) if (!valid(pin)) { complete = false; break; }
      if (complete) continue;
    }
    const pins = Array.isArray(c.pins) ? c.pins.filter(valid) : [];
    warnings.push(INCOMPLETE_PIN_WARNING + c.designator);
    components ??= snapshot.components.slice();
    components[index] = { ...c, pins, uncertainPinsOnly: true };
  }
  return components ? { ...snapshot, components,
    offlineCoverageWarnings: [...(snapshot.offlineCoverageWarnings ?? []), ...warnings] } : snapshot;
}

export function buildCircuitContext(
  snapshot: ProjectSnapshot,
  trustedProfiles: DatasheetConstraintProfile[],
  policy?: BoardPolicy,
): CircuitContext {
  snapshot = normalizeComponentPins(snapshot);
  const netToComponents = new Map<string, ProjectComponent[]>();
  const netToSets = new Map<string, Set<ProjectComponent>>();
  for (const c of snapshot.components) {
    for (const p of c.pins) {
      const net = p.net?.trim();
      if (!net) continue;
      let list = netToComponents.get(net);
      if (!list) { netToComponents.set(net, (list = [])); netToSets.set(net, new Set()); }
      const seen = netToSets.get(net)!;
      if (!seen.has(c)) { seen.add(c); list.push(c); }
    }
  }

  // Resolve a case-only spelling difference only when the netlist confirms
  // an identical physical pin. Distinct declared nets retain their identities.
  const declared = new Set(snapshot.nets.map((n) => n.name.trim()));
  const byUid = new Map(snapshot.components.filter((c) => c.uniqueId).map((c) => [c.uniqueId, c]));
  for (const { name, pins } of snapshot.nets) {
    const key = name.trim();
    if (!key || netToComponents.has(key)) continue;
    const aliases = new Set<string>();
    for (const pin of pins) {
      const comp = byUid.get(pin.uniqueId);
      if (!comp || comp.designator !== pin.designator || !pin.pinNumber) continue;
      const alias = comp.pins.find((p) => p.number === pin.pinNumber)?.net?.trim();
      if (alias && !declared.has(alias) && alias.toUpperCase() === key.toUpperCase()) aliases.add(alias);
    }
    if (aliases.size === 1) {
      const peers = netToComponents.get([...aliases][0]);
      if (peers) netToComponents.set(key, peers);
    }
  }

  const labels = new Map<string, string>();
  for (const net of snapshot.nets) {
    // Generated by BoardNets after reserving all explicit user labels.
    if ('sourceLabel' in net && typeof net.sourceLabel === 'string' && net.name.startsWith(net.sourceLabel + '@'))
      labels.set(net.name, net.sourceLabel);
  }
  const labelOf = (net: string) => labels.get(net) ?? net;
  const candidates = new Map<string, ResolvedRailVoltage[]>();
  const addSource = (source: ResolvedRailVoltage) => {
    const sources = candidates.get(source.net) ?? [];
    sources.push(source);
    candidates.set(source.net, sources);
  };
  const resolvedRails = new Map<string, ResolvedRailVoltage>();
  const railConflicts: Array<{ net: string; details: string }> = [];

  for (const [netName, spec] of Object.entries(policy?.operatingConditions?.railVoltages ?? {})) {
    const trimmed = netName.trim();
    if (!trimmed || !Number.isFinite(spec.nom)) continue;
    resolvedRails.set(trimmed, {
      net: trimmed, nomV: spec.nom, minV: spec.min ?? spec.nom, maxV: spec.max ?? spec.nom,
      source: 'user_operating_condition', basis: `User operatingConditions.railVoltages["${trimmed}"]`,
    });
  }

  const topologyRails = new Set<string>();
  for (const c of snapshot.components) {
    if (!isPopulated(c)) continue;
    const profile = isIcOrActive(c) ? matchDatasheetProfile(c, trustedProfiles) : undefined;
    const supply = supplyPinPattern(profile);
    for (const p of c.pins) {
      const net = p.net.trim();
      if (!net) continue;
      if (supply.test(p.name.trim()) || /^(?:PWR|VPP)$/i.test(p.name.trim())) topologyRails.add(net);
      else if (/^(?:V\+|PWR|VPP)$/i.test(labelOf(net)) && (isConnectorPlacement(c.designator, c.footprint ?? '', c) ||
          ((isCapacitor(c) || isLed(c)) && c.pins.some(pin => GROUND_NET_RE.test(pin.net.trim()))))) topologyRails.add(net);
    }
    if (snapshot.netlistSource !== 'canvas_fallback' && profile) {
      if (profile.linearRegulator && Number.isFinite(profile.linearRegulator.voutNominal)) {
        const voutNom = profile.linearRegulator.voutNominal;
        const outputs = new Set(c.pins.filter(p => /^v?out\d*$/i.test(p.name.trim())).map(p => p.net.trim()));
        for (const net of outputs) {
          if (!net || GROUND_NET_RE.test(net) || net.startsWith('$')) continue;
          addSource({
            net, nomV: voutNom, minV: voutNom * 0.95, maxV: voutNom * 1.05,
            source: 'deterministic_formula', basis: `Derived from ${formatCompLabel(c)} (${profile.profileId}) VOUT=${voutNom}V`,
          });
        }
      }

      if (!hasNonGroundReference(c) && profile.fbVrefV && profile.fbVrefV > 0 && !/[-_](?:3\.?3|5\.?0|12)\b|AP6320[35]/i.test(c.partNumber)) {
        const fbNet = c.pins.find((p) => p.net && /^(fb|vfb|feedback)$/i.test(p.name.trim()))?.net;
        if (fbNet) {
          const peers = netToComponents.get(fbNet) ?? [];
          if (!peers.some((o) => o !== c && isPopulated(o) && isIcOrActive(o))) {
            const fbRes = peers.filter((o) => isPopulatedResistor(o) && o.pins.length === 2);
            const tops: Array<{ net: string; ohms: number; tol: number }> = [], bots: Array<{ ohms: number; tol: number }> = [];
            let valid = fbRes.length === 2;
            for (const r of fbRes) {
              const otherNet = r.pins.find((p) => p.net !== fbNet)?.net?.trim() || '';
              const ohms = parseResistanceOhms(r);
              if (!otherNet || ohms === null || ohms <= 0) { valid = false; break; }
              const tol = parseResistorTolerancePct(r) ?? 0.01;
              if (GROUND_NET_RE.test(otherNet)) bots.push({ ohms, tol });
              else if (!otherNet.startsWith('$')) tops.push({ net: otherNet, ohms, tol });
              else valid = false;
            }
            if (valid && tops.length === 1 && bots.length === 1) {
              const vrefTol = profile.fbVrefTolPct ?? 0.02;
              const vCalc = Number((profile.fbVrefV * (1 + tops[0].ohms / bots[0].ohms)).toFixed(3));
              const vMin = Number((profile.fbVrefV * (1 - vrefTol) * (1 + (tops[0].ohms * (1 - tops[0].tol)) / (bots[0].ohms * (1 + bots[0].tol)))).toFixed(3));
              const vMax = Number((profile.fbVrefV * (1 + vrefTol) * (1 + (tops[0].ohms * (1 + tops[0].tol)) / (bots[0].ohms * (1 - bots[0].tol)))).toFixed(3));
              addSource({
                net: tops[0].net, nomV: vCalc, minV: vMin, maxV: vMax, source: 'deterministic_formula',
                basis: `Derived from ${formatCompLabel(c)} (${profile.profileId}) Vref=${profile.fbVrefV}V(±${(vrefTol * 100).toFixed(1)}%)*(1+${tops[0].ohms}/${bots[0].ohms}) -> [${vMin}V, ${vMax}V]`,
              });
            }
          }
        }
      }
    }
  }

  // A single rail can have many drivers. Never propagate a name or a
  // declaration through incompatible sources, including through dividers.
  const conflicted = new Set<string>();
  for (const net of [...candidates.keys()].sort()) {
    const drivers = candidates.get(net)!.sort((a, b) => a.basis.localeCompare(b.basis));
    const user = resolvedRails.get(net);
    const named = parseVoltageFromNetName(labelOf(net));
    const sources = user ? [...drivers, user] : [...drivers];
    const low = Math.max(...sources.map(s => s.minV));
    const high = Math.min(...sources.map(s => s.maxV));
    if (low > high || (named !== null && (named < low || named > high))) {
      const details = sources.map(s => s.basis + ' [' + s.minV + ', ' + s.maxV + ']V');
      if (named !== null) details.push(net + '=' + named + 'V');
      railConflicts.push({ net, details: details.join(' vs ') });
      conflicted.add(net);
      resolvedRails.delete(net);
    } else if (!user && named === null) {
      // Use the full envelope for worst-case checks, even for overlapping sources.
      resolvedRails.set(net, {
        ...drivers[0], minV: Math.min(...drivers.map(s => s.minV)), maxV: Math.max(...drivers.map(s => s.maxV)),
        basis: drivers.map(s => s.basis).join(' + '),
      });
    }
  }

  const isRailCandidate = (name: string) => {
    const net = name.trim();
    return !!net && !GROUND_NET_RE.test(net) && (topologyRails.has(net) || candidates.has(net) ||
      resolvedRails.has(net) || isPositivePowerRailNet(labelOf(net)));
  };

  const voltageSpecCache = new Map<string, ResolvedRailVoltage | null>();
  const resolveNetVoltageSpec = (netName: string): ResolvedRailVoltage | null => {
    const t = netName.trim();
    if (!t || conflicted.has(t)) return null;
    const hit = voltageSpecCache.get(t);
    if (hit !== undefined) return hit;
    const explicit = resolvedRails.get(t);
    if (explicit) { voltageSpecCache.set(t, explicit); return explicit; }
    const parsed = parseVoltageFromNetName(labelOf(t));
    const res: ResolvedRailVoltage | null = parsed !== null ? { net: t, nomV: parsed, minV: parsed, maxV: parsed, source: 'conditional_inference', basis: `Parsed from standard rail net name "${t}"` } : null;
    voltageSpecCache.set(t, res);
    return res;
  };
  const resolveNetVoltage = (netName: string): number | null => resolveNetVoltageSpec(netName)?.nomV ?? null;

  // Reference inputs are not power supplies. Infer only static, unloaded
  // dividers with two measured legs and a known rail. No chained guesses.
  const dividerPotentials = new Map<string, ResolvedRailVoltage>();
  if ((snapshot.netlistSource === 'jlceda_netlist_v2' || (snapshot.netlistSource === 'epro2_schema' &&
      !snapshot.uncertainDesignators?.length && !snapshot.offlineCoverageWarnings?.length))) for (const [net, peers] of netToComponents) {
    if (conflicted.has(net) || resolvedRails.has(net) || parsePotentialFromNetName(labelOf(net)) !== null || GROUND_NET_RE.test(net)) continue;
    const dc = peers.filter(c => isPopulated(c) && !isCapacitor(c));
    const resistors = dc.filter(isPopulatedResistor);
    if (resistors.length !== 2 || dc.some(c => !isResistor(c) &&
      (!isIcOrActive(c) || c.pins.some(p => p.net === net && !/^(?:VREFDQ|VREFCA|VREF_IN|VREFIN)$/i.test(p.name.trim()))))) continue;
    const legs = resistors.map(c => ({
      ref: c.designator, net: c.pins.length === 2 ? c.pins.find(p => p.net !== net)?.net : undefined,
      ohms: parseResistanceOhms(c), tol: parseResistorTolerancePct(c),
    }));
    const low = legs.find(l => l.net && GROUND_NET_RE.test(l.net));
    const high = legs.find(l => l !== low);
    if (!low?.ohms || !high?.ohms || !high.net || low.ohms <= 0 || high.ohms <= 0 ||
        low.tol == null || high.tol == null || railConflicts.some(c => c.net === high.net)) continue;
    const supply = resolveNetVoltageSpec(high.net);
    if (!supply || supply.minV <= 0) continue;
    const ratio = (a: number, b: number) => b / (a + b);
    dividerPotentials.set(net, {
      net, source: 'deterministic_formula',
      nomV: Number((supply.nomV * ratio(high.ohms, low.ohms)).toPrecision(12)),
      minV: supply.minV * ratio(high.ohms * (1 + high.tol), low.ohms * (1 - low.tol)),
      maxV: supply.maxV * ratio(high.ohms * (1 - high.tol), low.ohms * (1 + low.tol)),
      basis: `${high.net} (${supply.nomV} V) → ${high.ref} ${high.ohms}Ω ±${high.tol*100}% → ${net} → ${low.ref} ${low.ohms}Ω ±${low.tol*100}% → ${low.net}。静态高阻分压估算，未计输入漏电及瞬态。`,
    });
  }

  const potentialCache = new Map<string, number | null>();
  const resolveNetPotential = (netName: string): number | null => {
    const t = netName.trim();
    if (!t || conflicted.has(t)) return null;
    const hit = potentialCache.get(t);
    if (hit !== undefined) return hit;
    const res = GROUND_NET_RE.test(t) ? 0 : (resolvedRails.get(t)?.nomV ?? dividerPotentials.get(t)?.nomV ?? parsePotentialFromNetName(labelOf(t)));
    potentialCache.set(t, res);
    return res;
  };

  const seriesPeerCache = new Map<string, Map<number, SeriesPeer[]>>();
  const findConnectedPeersThroughSeries = (netName: string, maxSeriesOhms = 330): SeriesPeer[] => {
    const startNet = netName.trim();
    if (!startNet) return [];
    const cached = seriesPeerCache.get(startNet)?.get(maxSeriesOhms);
    if (cached) return cached.slice();

    type Q = { net: string; ohms: number };
    const cmp = (a: Q, b: Q) => (a.ohms !== b.ohms ? a.ohms - b.ohms : a.net < b.net ? -1 : a.net > b.net ? 1 : 0);
    const heap: Q[] = [];
    const push = (e: Q) => {
      let i = heap.length; heap.push(e);
      while (i > 0) { const p = (i - 1) >> 1; if (cmp(heap[p], e) <= 0) break; heap[i] = heap[p]; i = p; }
      heap[i] = e;
    };
    const pop = (): Q => {
      const top = heap[0], last = heap.pop()!;
      if (heap.length > 0) {
        let i = 0;
        while (true) {
          const l = i * 2 + 1, r = l + 1;
          if (l >= heap.length) break;
          const c = r < heap.length && cmp(heap[r], heap[l]) < 0 ? r : l;
          if (cmp(last, heap[c]) <= 0) break;
          heap[i] = heap[c]; i = c;
        }
        heap[i] = last;
      }
      return top;
    };

    const bestOhms = new Map<string, number>([[startNet, 0]]);
    const peers: SeriesPeer[] = [];
    push({ net: startNet, ohms: 0 });
    while (heap.length > 0) {
      const cur = pop();
      if (cur.ohms !== bestOhms.get(cur.net)) continue;
      for (const comp of netToComponents.get(cur.net) ?? []) {
        peers.push({ comp, viaNet: cur.net, viaSeriesOhms: cur.ohms });
        if (comp.pins.length !== 2 || !isPopulated(comp)) continue;
        let stepOhms: number | null = null;
        if (isPopulatedResistor(comp)) {
          const r = parseResistanceOhms(comp);
          if (r !== null && r <= maxSeriesOhms) stepOhms = r;
        } else if (isInductorOrBead(comp) && /bead|fb|磁珠/i.test(`${comp.designator} ${comp.partNumber} ${comp.displayName}`)) {
          stepOhms = 1;
        }
        if (stepOhms === null || cur.ohms + stepOhms > maxSeriesOhms) continue;
        const otherNet = comp.pins.find((p) => p.net?.trim() && p.net.trim() !== cur.net)?.net?.trim();
        if (!otherNet || GROUND_NET_RE.test(otherNet) || conflicted.has(otherNet) || resolveNetVoltage(otherNet) !== null) continue;
        const nextOhms = cur.ohms + stepOhms;
        if (nextOhms >= (bestOhms.get(otherNet) ?? Infinity)) continue;
        bestOhms.set(otherNet, nextOhms);
        push({ net: otherNet, ohms: nextOhms });
      }
    }
    let byLimit = seriesPeerCache.get(startNet);
    if (!byLimit) seriesPeerCache.set(startNet, (byLimit = new Map()));
    byLimit.set(maxSeriesOhms, peers);
    return peers.slice();
  };

  const getDerivedRailTelemetry = (): DerivedRailTelemetry[] =>
    [...resolvedRails.values(), ...dividerPotentials.values()].map((r) => ({ net: r.net, voltageV: r.nomV, minV: r.minV, maxV: r.maxV, source: r.source, basis: r.basis }));

  return { netToComponents, isRailCandidate, resolvedRails, dividerPotentials, railConflicts, resolveNetVoltage, resolveNetVoltageSpec, resolveNetPotential, findConnectedPeersThroughSeries, getDerivedRailTelemetry };
}
