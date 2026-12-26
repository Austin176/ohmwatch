// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { I2C_MISSING, I2C_SIZING } from './i2cPullups.ts';
import { definitions } from './engineering/catalog.ts';
import { sha256Canonical } from './stageInvalidation.ts';
import type { AuditFinding } from './types.ts';

type Target = Pick<AuditFinding, 'ruleId' | 'designators' | 'nets' | 'componentIds' | 'structuredEvidence' | 'pinTarget'>;

// Historical fingerprints and semantic reviews used a mixed list of references.
// Keep that wire format at those boundaries only, never in the physical net index.
export function legacyFindingRefs(f: Target): string[] {
  const p = f.pinTarget;
  return p ? [...f.nets, f.designators[0] + '.' + p.name + '(#' + p.number + ')'] : f.nets;
}

function legacyPin(f: Target) {
  // Only old pin findings appended the display tag after the actual net.
  if (f.pinTarget || !f.ruleId.startsWith('DS-') || f.nets.length > 2) return;
  const tag = /^(.+?)\.([^()]+)\(#([^)]+)\)$/.exec(f.nets.at(-1) ?? '');
  if (tag && f.designators.includes(tag[1])) {
    return { instance: f.componentIds?.[0] || tag[1], name: tag[2], number: tag[3] };
  }
}

export function findingKey(boardId: string | undefined, f: Target): string {
  const pin = f.pinTarget ?? legacyPin(f);
  if (pin) return sha256Canonical([boardId, f.ruleId, pin.instance, pin.number, pin.name]);
  // Pull-ups are properties of a bus line. Attaching a resistor changes its evidence, not its identity.
  const bus = f.ruleId === I2C_MISSING || f.ruleId === I2C_SIZING;
  return sha256Canonical([boardId, f.ruleId, [...f.nets].sort(),
    bus ? null : [f.componentIds?.length ? [...f.componentIds].sort() : [...f.designators].sort(), definitions.has(f.ruleId) ? null : f.structuredEvidence?.target]]);
}

export function bindFindingEvidence(snapshot: ProjectSnapshot, findings: AuditFinding[]): void {
  if (!findings.length) return;
  const { boardId, boardName } = snapshot;
  const parts = new Map<string, string[]>();
  const nets = new Map<string, string[]>();
  function add(map: Map<string, string[]>, key: string, hash: string) {
    const group = map.get(key);
    if (group) group.push(hash);
    else map.set(key, [hash]);
  }
  for (const c of snapshot.components) {
    const hash = sha256Canonical([c.uniqueId, c.partNumber, c.footprint, c.value, c.ratedVoltage, c.addIntoBom,
      c.pins.map(p => [p.number, p.name, p.net]).sort()]);
    add(parts, c.designator, hash);
    for (const net of new Set(c.pins.map(p => p.net).filter(Boolean))) add(nets, net, hash);
  }
  const digest = (map: Map<string, string[]>) => new Map([...map].map(([key, values]) => [key, sha256Canonical(values.sort())]));
  const devices = digest(parts), connections = digest(nets);
  for (const f of findings) {
    const legacy = legacyPin(f);
    if (legacy) {
      f.nets = f.nets.slice(0, -1);
      f.pinTarget = { ...legacy, expected: f.suggestion, observed: f.nets[0] || 'OPEN' };
    }
    f.findingKey = findingKey(f.stage === 'GBR' ? undefined : boardId, f);
    f.evidenceHash = sha256Canonical([f.findingKey, f.ruleVersion, f.conclusion, f.severity, f.evidence, f.structuredEvidence,
      f.designators.map(d => devices.get(d.replace(/\[.*\]$/, ''))).sort(), f.nets.map(n => connections.get(n)).sort()]);
    if (boardId && f.stage !== 'GBR') {
      f.autoFixable = false;
      f.boardId = boardId;
      f.title = '[' + (boardName || boardId) + '] ' + f.title;
    }
  }
}
