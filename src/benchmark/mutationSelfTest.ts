// SPDX-License-Identifier: AGPL-3.0-only
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildPowerOnSimulation } from '../analyzer/powerOnSimulator.ts';
import { runDeterministicAudit, runDeterministicAuditWithCoverage } from '../analyzer/rules.ts';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { collectOfflineSnapshotFromProject } from '../collector/offlineEdaParser.ts';
import { BUILTIN_DATASHEET_PROFILES } from '../datasheet/builtinProfiles.ts';

export const boardPath = fileURLToPath(new URL('../../showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2', import.meta.url));
const digest = () => createHash('sha256').update(readFileSync(boardPath)).digest('hex');
type Board = ProjectSnapshot;
function part(board: Board, ref: string) {
  const c = board.components.find(x => x.designator === ref);
  if (!c) throw new Error('Missing fixture component ' + ref);
  return c;
}
function remove(board: Board, ref: string) {
  const target = part(board, ref);
  board.components = board.components.filter(c => c !== target);
}

// The offline collector stores both views of connectivity. Keep them in sync.
function reindex(board: Board) {
  const nets = new Map<string, Board['nets'][number]>();
  for (const { pins, designator, uniqueId } of board.components) {
    for (const { net, name, number } of pins) {
      if (!net) continue;
      const entry = nets.get(net) ?? { name: net, pins: [] };
      entry.pins.push({ designator, uniqueId, pinName: name, pinNumber: number });
      nets.set(net, entry);
    }
  }
  board.nets = [...nets.values()];
}

const mutations: [string, string, string, (b: Board) => void][] = [
  ['C1 rated 2 V on 5 V', 'DERATE-CAP-VOLTAGE', 'C1', b => {
    part(b, 'C1').ratedVoltage = '2V';
  }],
  ['0.1 ohm rail short', 'ELEC-POWER-RAIL-SHORT-RESISTOR', 'R99', b => {
    b.components.push({ designator: 'R99', uniqueId: 'short', partNumber: '', displayName: '0.1Ω', value: '0.1Ω',
      pins: [{ number: '1', name: '1', net: '+5V' }, { number: '2', name: '2', net: 'GND' }] });
  }],
  ['Remove R1 and open CC1', 'PROTO-USBC-CC-PULLDOWN', 'USB1', b => {
    remove(b, 'R1');
    part(b, 'USB1').pins.find(p => p.name === 'CC1')!.net = '';
  }],
  ['Remove SDA pull-up R8', 'PROTO-I2C-MISSING-PULLUP', 'I2C1_SDA', b => remove(b, 'R8')],
  ['Float BOOT0', 'DS-STM32-BOOT0-FLOAT', 'U1', b => {
    remove(b, 'R5');
    part(b, 'U1').pins.find(p => p.name === 'BOOT0')!.net = '';
  }],
  ['5 V CH340 to 3.3 V MCU', 'ELEC-CROSS-VOLTAGE-DOMAIN', 'U2', b => {
    for (const p of part(b, 'U2').pins) {
      if (p.name === 'VCC') p.net = '+5V';
      if (p.name === 'V3') p.net = 'CH340_V3';
    }
  }],
  ['Bypass LED1 resistor R3', 'ELEC-LED-CURRENT-LIMIT', 'LED1', b => {
    remove(b, 'R3');
    part(b, 'LED1').pins.find(p => p.name === 'A')!.net = '+3V3';
  }],
  ['Synthetic isolator with bridged grounds', 'ELEC-ISOLATION-GROUND-SHORT', 'U99', b => {
    b.components.push({ designator: 'U99', uniqueId: 'isolator', partNumber: 'ADuM1201', displayName: 'Digital isolator',
      pins: [{ number: '4', name: 'GND1', net: 'GND' }, { number: '5', name: 'GND2', net: 'GND' }] });
  }],
];

export function runMutationSelfTest() {
  const sha256 = digest();
  const board = collectOfflineSnapshotFromProject(boardPath);
  const { findings: all, coverage } = runDeterministicAuditWithCoverage(board);
  const sch = coverage.stageSummaries?.SCH;
  const schematic = all.filter(f => f.stage === 'SCH');
  const simulation = buildPowerOnSimulation(board, all, BUILTIN_DATASHEET_PROFILES).boardSummary;
  const baseline = {
    schematicConclusion: sch?.conclusion ?? 'UNKNOWN',
    executedRules: sch?.executedRules ?? 0,
    schematicFindings: schematic.length,
    pcbRisks: all.filter(f => f.stage === 'PCB' && f.conclusion === 'RISK').map(f => f.ruleId),
    simulation,
  };
  // Removing Rd alone can leave a named single-pin net. Measure this separately from an open pin.
  const namedCc = structuredClone(board);
  remove(namedCc, 'R1');
  reindex(namedCc);
  const namedCcDetected = runDeterministicAudit(namedCc, { stages: ['SCH'] }).some(f =>
    f.ruleId === 'PROTO-USBC-CC-PULLDOWN' && f.designators.includes('USB1') &&
    (f.conclusion === 'FAIL' || f.conclusion === 'RISK'));
  const results = mutations.map(([name, rule, target, inject]) => {
    const copy = structuredClone(board);
    inject(copy);
    reindex(copy);
    const findings = runDeterministicAudit(copy, { stages: ['SCH'] });
    const hits = findings.filter(f => f.ruleId === rule);
    const hit = hits.find(f => ['FAIL', 'RISK'].includes(f.conclusion ?? '') &&
      [...f.designators, ...f.nets].includes(target));
    const killed = !!hit && !schematic.some(f => f.ruleId === rule);
    return { name, rule, target, killed, conclusion: hit?.conclusion ?? 'UNKNOWN',
      simulation: buildPowerOnSimulation(copy, findings, BUILTIN_DATASHEET_PROFILES).boardSummary.overallVerdict,
      reason: killed ? undefined : hit ? 'Already present in baseline' : hits.length
        ? 'Wrong target or inconclusive finding' : 'Expected rule did not fire',
      evidence: hits.map(f => ({ refs: f.designators, nets: f.nets, conclusion: f.conclusion })) };
  });
  const killed = results.filter(r => r.killed).length;
  const unchanged = sha256 === digest();
  const ok = unchanged && sch?.runState === 'COMPLETED' && sch.executedRules > 0 &&
    !schematic.length && !all.some(f => f.conclusion === 'FAIL') &&
    simulation.hasSchematic && simulation.overallVerdict === 'NOMINAL' && !simulation.unknownRailCount && killed === mutations.length;
  return { sha256, unchanged, baseline, results, killed, total: mutations.length, namedCcDetected, ok };
}

export function mutationMarkdown(report: ReturnType<typeof runMutationSelfTest>) {
  const { baseline, killed, total, sha256, unchanged, results, ok } = report;
  return [
    '# STM32F103 MiniDev Rev2 mutation self-test', '',
    `SHA-256 \`${sha256}\` · unchanged ${unchanged} · gate ${ok ? 'PASS' : 'FAIL'}`,
    `SCH ${baseline.schematicConclusion} · findings ${baseline.schematicFindings} · PCB risks ${baseline.pcbRisks.length} · power-on ${baseline.simulation.overallVerdict}`,
    `Additional check outside the eight cases: remove R1 but retain USB_CC1 net — ${report.namedCcDetected ? 'detected' : 'missed'}.`,
    `Killed ${killed}/${total} (rule detection, including RISK)`, '',
    '| Mutation | Rule | Target | Conclusion | Power-on | Detection |', '|---|---|---|---|---|---|',
    ...results.map(r => `| ${r.name} | ${r.rule} | ${r.target} | ${r.conclusion} | ${r.simulation} | ${r.reason ?? 'Killed'} |`),
  ].join('\n');
}
