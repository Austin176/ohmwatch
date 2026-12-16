// SPDX-License-Identifier: AGPL-3.0-only
import type { CircuitContext } from '../analyzer/circuitContext.ts';
import { isResistor, isTwoPinDiode } from '../analyzer/componentClassifiers.ts';
import { GROUND_NET_RE, POSITIVE_POWER_PIN_RE } from '../analyzer/netParsers.ts';
import type { AuditFinding } from '../analyzer/types.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { matchDatasheetProfile } from '../datasheet/profileLoader.ts';
import type { DatasheetConstraintProfile } from '../datasheet/types.ts';
import type { AiCandidateFinding, AiFindingVerificationStatus, AiReviewStage, VerifiedAiFinding } from './reviewTypes.ts';

const normalizeDes = (d: string): string => d.replace(/\[.*\]$/, '').trim().toUpperCase();
const LOCAL_PATH_OR_CROSS_PROJECT_RE = /(?:[a-zA-Z]:\\|\\\\[^\\\s]+\\|\/(?:Users|home|etc|var|tmp)\/|\.\.[/\\])/;

function verifyInductiveFlybackAbsence(snapshot: ProjectSnapshot, citedComps: ProjectComponent[]): { verified: boolean; refuted: boolean; detail: string } {
  const inductiveComp = citedComps.find((c) =>
    /^(K|RLY|RELAY|L|SOL|M|MOT)\d*/i.test(c.designator.trim()) ||
    /\b(relay|solenoid|coil|inductor|motor|继电器|电磁阀)\b/i.test(`${c.partNumber} ${c.displayName} ${c.description ?? ''}`),
  );
  if (!inductiveComp) return { verified: false, refuted: false, detail: 'Cited components do not clearly identify an inductive coil/relay.' };

  const coilPins = inductiveComp.pins.filter((p) => p.net && (/^(coil|a1|a2|1|2|\+|\-)$/i.test(p.name.trim()) || inductiveComp.pins.length === 2));
  const coilNets = Array.from(new Set(coilPins.map((p) => p.net.trim()).filter(Boolean)));
  if (coilNets.length < 2) return { verified: false, refuted: false, detail: `Inductive component ${inductiveComp.designator} has fewer than 2 resolved coil nets.` };

  const netSet = new Set(coilNets);
  const protectionDiode = snapshot.components.find((c) => {
    if (c.addIntoBom === false || !isTwoPinDiode(c) || c.pins.length !== 2) return false;
    const anode = c.pins.find((p) => /^(a|anode)$/i.test(p.name.trim()));
    const cathode = c.pins.find((p) => /^(k|cathode)$/i.test(p.name.trim()));
    if (!anode?.net || !cathode?.net || anode.net === cathode.net || !netSet.has(anode.net) || !netSet.has(cathode.net)) return false;
    return snapshot.components.some((x) => x.addIntoBom !== false && x !== inductiveComp &&
      x.pins.some((p) => /^(d|drain|c|collector)$/i.test(p.name.trim()) && p.net === anode.net) &&
      x.pins.some((p) => /^(s|source|e|emitter)$/i.test(p.name.trim()) && GROUND_NET_RE.test(p.net)));
  });
  if (protectionDiode) {
    return { verified: false, refuted: true, detail: `LEGAL_PROTECTION_PRESENT: ${protectionDiode.designator}(${protectionDiode.partNumber}) is an external diode in the expected orientation across ${coilNets.join(' / ')}.` };
  }

  const switchComp = snapshot.components.find((c) => c !== inductiveComp && c.addIntoBom !== false && /^(Q|M|U)\d*/i.test(c.designator.trim()) &&
    c.pins.some((p) => p.net && netSet.has(p.net.trim()) && /^(d|drain|c|collector|out|sw|sink)/i.test(p.name.trim())));
  if (!switchComp) return { verified: false, refuted: false, detail: `No active switching transistor/driver found on coil nets (${coilNets.join(', ')}).` };

  return {
    verified: true, refuted: false,
    detail: `TOPOLOGY_SUPPORTS_RISK: Inductive load ${inductiveComp.designator} across (${coilNets.join(' ↔ ')}) is switched by ${switchComp.designator} ; no matching reverse-biased external diode was identified. Integrated clamps, snubbers, switching state and energy limits remain unverified.`,
  };
}

function verifyPartialPowerBackfeed(
  snapshot: ProjectSnapshot,
  citedComps: ProjectComponent[],
  citedNets: string[],
  circuitContext?: CircuitContext,
): { verified: boolean; refuted: boolean; detail: string } {
  if (!citedNets.length || !citedComps.length) return { verified: false, refuted: false, detail: 'Missing cited nets or components for back-power check.' };
  const signalNet = citedNets[0].trim();
  if (!snapshot.nets.some((n) => n.name.trim() === signalNet)) return { verified: false, refuted: true, detail: `Signal net "${signalNet}" does not exist in netlist.` };

  const targetIc = citedComps.find((c) => c.addIntoBom !== false && c.pins.some((p) => p.net === signalNet));
  if (!targetIc) return { verified: false, refuted: false, detail: 'No populated target connected to the cited signal.' };
  const icSupplyNets = new Set(targetIc.pins.filter((p) => p.net && POSITIVE_POWER_PIN_RE.test(p.name.trim())).map((p) => p.net.trim()));
  if (icSupplyNets.size === 0) return { verified: false, refuted: false, detail: `${targetIc.designator} has no identified supply rail pin.` };

  const pullup = snapshot.components.find((c) => {
    if (c.addIntoBom === false || !isResistor(c) || c.pins.length !== 2) return false;
    const n0 = c.pins[0].net?.trim();
    const n1 = c.pins[1].net?.trim();
    const other = n0 === signalNet ? n1 : n1 === signalNet ? n0 : null;
    if (!other || GROUND_NET_RE.test(other) || icSupplyNets.has(other)) return false;
    const otherV = circuitContext?.resolveNetVoltage(other) ?? null;
    return (otherV !== null && otherV >= 1.5) || /^(vcc|vdd|3v3|5v|\+3v3|\+5v|vbat|vbus)/i.test(other);
  });
  if (pullup) {
    const otherNet = pullup.pins[0].net?.trim() === signalNet ? pullup.pins[1].net?.trim() : pullup.pins[0].net?.trim();
    return {
      verified: true, refuted: false,
      detail: `TOPOLOGY_SUPPORTS_RISK: ${targetIc.designator} (powered by ${Array.from(icSupplyNets).join('/')}) connects on ${signalNet} to pull-up ${pullup.designator} tied to distinct rail ${otherNet}, which could cause back-powering if the rails are independently switched and the input lacks power-off isolation. Confirm operating state and Ioff/clamp specifications.`,
    };
  }
  return { verified: false, refuted: false, detail: `Could not objectively prove a cross-domain pull-up back-powering path on ${signalNet}.` };
}

function checkSpecCounterEvidence(candidate: AiCandidateFinding, matchedComps: ProjectComponent[], trustedProfiles?: DatasheetConstraintProfile[]): string | null {
  const claim = candidate.claimedSpecValue;
  if (!claim || !trustedProfiles?.length) return null;
  const targetDes = normalizeDes(claim.designator);
  for (const comp of matchedComps) {
    if (normalizeDes(comp.designator) !== targetDes) continue;
    const profile = matchDatasheetProfile(comp, trustedProfiles);
    const vc = profile?.voltageConstraints;
    if (!profile || !vc) continue;
    const verifiedMap = { abs_max_v: vc.absoluteMaximum?.max, operating_v_max: vc.operatingRange?.max, operating_v_min: vc.operatingRange?.min };
    const verified = verifiedMap[claim.parameter];
    if (typeof verified === 'number' && Math.abs(claim.valueV - verified) > 0.25) {
      return `SPEC_PARAMETER_CONTRADICTS_VERIFIED_DATASHEET:${comp.designator}.${claim.parameter} claimed=${claim.valueV}V verified=${verified}V (${profile.profileId})`;
    }
  }
  return null;
}

function findDeterministicDuplicate(candidate: AiCandidateFinding, deterministicFindings?: AuditFinding[]): AuditFinding | undefined {
  if (!deterministicFindings?.length) return undefined;
  const key = (arr: string[], norm: (s: string) => string) => [...arr].map(norm).filter(Boolean).sort().join(',');
  const cDes = key(candidate.designators ?? [], normalizeDes);
  const cNets = key(candidate.nets ?? [], (n) => n.trim().toUpperCase());
  if (!cDes && !cNets) return undefined;
  return deterministicFindings.find((df) =>
    (candidate.ruleId && df.ruleId === candidate.ruleId) ||
    Boolean(cDes && cDes === key(df.designators, normalizeDes) && cNets && cNets === key(df.nets, (n) => n.trim().toUpperCase()) && df.category === candidate.category),
  );
}

export function verifyAiCandidateFinding(params: {
  candidate: AiCandidateFinding;
  snapshot: ProjectSnapshot;
  circuitContext?: CircuitContext;
  toolEvidenceUsed?: string[];
  stage?: AiReviewStage;
  trustedProfiles?: DatasheetConstraintProfile[];
  existingDeterministicFindings?: AuditFinding[];
}): VerifiedAiFinding {
  const { candidate, snapshot, circuitContext, toolEvidenceUsed = [], trustedProfiles, existingDeterministicFindings } = params;
  const stage: AiReviewStage = params.stage ?? candidate.stage ?? 'SCH';
  const makeResult = (verificationStatus: AiFindingVerificationStatus, verificationBasis: string[], rejectionReasons?: string[]): VerifiedAiFinding => ({
    ...candidate, stage, autoFixable: false, verificationStatus, verificationBasis,
    ...(rejectionReasons ? { rejectionReasons } : {}), sourceEngine: 'ai_independent_review', toolEvidenceUsed,
  });

  const rejectionReasons: string[] = [];
  const verificationBasis: string[] = [];
  if (!candidate.title?.trim() || !candidate.evidence?.trim()) rejectionReasons.push('MISSING_TITLE_OR_EVIDENCE');
  const combinedText = `${candidate.title ?? ''} ${candidate.evidence ?? ''} ${candidate.discoveryReason ?? ''}`;
  if (LOCAL_PATH_OR_CROSS_PROJECT_RE.test(combinedText)) rejectionReasons.push('CROSS_PROJECT_OR_LOCAL_PATH_REFERENCE');

  const dupDet = findDeterministicDuplicate(candidate, existingDeterministicFindings);
  if (dupDet) return makeResult('REJECTED', [`DUPLICATE_OF_DETERMINISTIC(${dupDet.ruleId})`], [`DUPLICATE_OF_DETERMINISTIC_FINDING:${dupDet.ruleId}`]);

  if (stage === 'GBR') {
    const g = snapshot.gerberData;
    if (!g) rejectionReasons.push('NO_GERBER_DATA_IN_SNAPSHOT');
    else {
      const validLayers = new Set([...g.files.map((f) => f.path.trim().toLowerCase()), ...g.files.map((f) => f.layerRole.trim().toLowerCase())]);
      const citedLayers = (candidate.gerberLayers ?? []).map((x) => x.trim()).filter(Boolean);
      if (citedLayers.length === 0 && !candidate.pcbRegion?.trim()) rejectionReasons.push('NO_GROUNDED_GERBER_LAYERS_OR_REGION');
      for (const layerRef of citedLayers) if (!validLayers.has(layerRef.toLowerCase())) rejectionReasons.push(`HALLUCINATED_GERBER_LAYER:${layerRef}`);
      if (candidate.objectiveCheckKind === 'gerber_manufacturing_recheck' && /missing.*solder\s*mask|缺.*阻焊/i.test(combinedText) &&
          g.files.some((f) => f.layerRole === 'soldermask_top') && g.files.some((f) => f.layerRole === 'soldermask_bottom')) {
        rejectionReasons.push('REFUTED_BY_GERBER_LAYER_CHECK:both_soldermask_layers_present');
      }
    }
    if (rejectionReasons.length > 0) return makeResult('REJECTED', ['FAILED_GERBER_GROUNDING'], rejectionReasons);
    verificationBasis.push(`GROUNDED_IN_GERBER(${(candidate.gerberLayers ?? []).join(', ') || candidate.pcbRegion})`);
    return makeResult(candidate.objectiveCheckKind === 'gerber_manufacturing_recheck' && Boolean(snapshot.gerberData) ? 'SUPPORTED_RISK' : 'HYPOTHESIS', verificationBasis);
  }

  const pcbOnlyGrounded = stage === 'PCB' && !(candidate.designators?.length) && Boolean(candidate.pcbRegion?.trim()) && Boolean(candidate.nets?.length);
  if (!(candidate.designators?.length) && !pcbOnlyGrounded) rejectionReasons.push('NO_GROUNDED_DESIGNATORS');

  const compsByNorm = new Map<string, ProjectComponent[]>();
  for (const c of snapshot.components) {
    const key = normalizeDes(c.designator);
    const list = compsByNorm.get(key) ?? [];
    list.push(c);
    compsByNorm.set(key, list);
  }
  const pcbCompSet = new Set((snapshot.pcbComponents ?? []).map((c) => normalizeDes(c.designator)));
  const matchedComps: ProjectComponent[] = [];
  const matchedSet = new Set<ProjectComponent>();
  for (const des of candidate.designators ?? []) {
    const foundList = compsByNorm.get(normalizeDes(des));
    if (!foundList?.length && !(stage === 'PCB' && pcbCompSet.has(normalizeDes(des)))) {
      rejectionReasons.push(`HALLUCINATED_DESIGNATOR:${des}`);
    } else if (foundList?.length) {
      for (const found of foundList) {
        if (!matchedSet.has(found)) { matchedSet.add(found); matchedComps.push(found); }
      }
    }
  }

  const allNetNames = new Set([
    ...snapshot.nets.map((n) => n.name.trim()),
    ...(stage === 'PCB' ? [...(snapshot.pcbPads ?? []), ...(snapshot.pcbVias ?? []), ...(snapshot.pcbTraceSegments ?? [])].map((x) => (x.net ?? '').trim()).filter(Boolean) : []),
  ]);
  const citedCompNets = new Set([
    ...matchedComps.flatMap((c) => c.pins.map((p) => p.net.trim()).filter(Boolean)),
    ...(stage === 'PCB' ? (snapshot.pcbPads ?? []).filter((p) => (candidate.designators ?? []).some((d) => normalizeDes(d) === normalizeDes(p.designator))).map((p) => (p.net ?? '').trim()).filter(Boolean) : []),
  ]);
  const resolvePins = (ref: string) => {
    const sepMatch = /^([^.:]+)[.:](.+)$/.exec(ref.trim());
    const comps = sepMatch ? matchedComps.filter((c) => normalizeDes(c.designator) === normalizeDes(sepMatch[1])) : matchedComps;
    const pinExpr = (sepMatch ? sepMatch[2] : ref).trim();
    const parsed = /^#?([^()]+?)(?:\(#([^()]+)\))?$/.exec(pinExpr);
    if (!parsed?.[1]) return [];
    const name = parsed[1].trim().toUpperCase();
    const num = parsed[2]?.trim().toUpperCase();
    const seenPins = new Set<string>();
    const out: ProjectComponent['pins'] = [];
    for (const c of comps) {
      for (const p of c.pins) {
        if ((p.name.trim().toUpperCase() === name || p.number.trim().toUpperCase() === name) && (!num || p.number.trim().toUpperCase() === num)) {
          const pinKey = `${c.uniqueId || c.designator}::${p.number.trim().toUpperCase()}::${p.name.trim().toUpperCase()}`;
          if (!seenPins.has(pinKey)) { seenPins.add(pinKey); out.push(p); }
        }
      }
    }
    return out;
  };

  for (const net of candidate.nets ?? []) {
    const ref = net.trim();
    if (allNetNames.has(ref)) {
      if (!pcbOnlyGrounded && matchedComps.length > 0 && !citedCompNets.has(ref)) rejectionReasons.push(`DISCONNECTED_NET_CITED:${ref}`);
    } else if (!(/[.:]/.test(ref) && resolvePins(ref).length === 1)) {
      rejectionReasons.push(`HALLUCINATED_NET:${ref}`);
    }
  }
  const explicitPins = (candidate.pins ?? []).map((ref) => ({ ref, pins: resolvePins(ref.trim()) }));
  for (const { ref, pins } of explicitPins) if (pins.length !== 1) rejectionReasons.push(`HALLUCINATED_OR_AMBIGUOUS_PIN:${ref}`);

  const specMismatch = checkSpecCounterEvidence(candidate, matchedComps, trustedProfiles);
  if (specMismatch) rejectionReasons.push(specMismatch);
  if (rejectionReasons.length > 0) return makeResult('REJECTED', ['FAILED_REAL_CIRCUIT_GROUNDING'], rejectionReasons);

  verificationBasis.push(`GROUNDED_IN_NETLIST(${matchedComps.map((c) => c.designator).join(', ') || candidate.pcbRegion || 'PCB'})`);

  let objectivelyVerified = false;
  let objectivelyRefuted = false;
  if (candidate.objectiveCheckKind === 'inductive_flyback_absence') {
    const chk = verifyInductiveFlybackAbsence(snapshot, matchedComps);
    verificationBasis.push(chk.detail); objectivelyVerified = chk.verified; objectivelyRefuted = chk.refuted;
  } else if (candidate.objectiveCheckKind === 'partial_power_backfeed') {
    const chk = verifyPartialPowerBackfeed(snapshot, matchedComps, candidate.nets, circuitContext);
    verificationBasis.push(chk.detail); objectivelyVerified = chk.verified; objectivelyRefuted = chk.refuted;
  } else if (candidate.objectiveCheckKind === 'floating_critical_pin') {
    const citedPins = explicitPins.flatMap((x) => x.pins);
    const hasOpenPin = citedPins.some((p) => !p.net?.trim());
    if (citedPins.length && !hasOpenPin) { objectivelyRefuted = true; verificationBasis.push('REFUTED: the explicitly cited pins are actually connected in netlist.'); }
    else if (hasOpenPin) { objectivelyVerified = true; verificationBasis.push('OPEN_PIN_IN_NETLIST: required function and applicable operating state must be verified from device constraints.'); }
  } else if (candidate.objectiveCheckKind === 'pcb_geometry_recheck' && stage === 'PCB') {
    const targetNets = new Set((candidate.nets ?? []).map((n) => n.trim().toUpperCase()));
    const vias = (snapshot.pcbVias ?? []).filter((v) => targetNets.has((v.net ?? '').trim().toUpperCase()));
    const traces = (snapshot.pcbTraceSegments ?? []).filter((t) => targetNets.has((t.net ?? '').trim().toUpperCase()));
    if (/single\s+via|单过孔|单颗过孔/i.test(combinedText) && vias.length >= 2) {
      objectivelyRefuted = true;
      verificationBasis.push(`REFUTED_BY_PCB_GEOMETRY: found ${vias.length} parallel vias on cited net(s).`);
    } else if (vias.length > 0 || traces.length > 0 || (snapshot.pcbPads?.length ?? 0) > 0) {
      objectivelyVerified = true;
      verificationBasis.push(`PCB_GEOMETRY_GROUNDED: matched ${traces.length} traces, ${vias.length} vias on cited net(s).`);
    }
  }

  if (objectivelyRefuted) return makeResult('REJECTED', verificationBasis, ['REFUTED_BY_OBJECTIVE_TOPOLOGY_VERIFIER']);
  return makeResult(objectivelyVerified ? 'SUPPORTED_RISK' : 'HYPOTHESIS', verificationBasis);
}
