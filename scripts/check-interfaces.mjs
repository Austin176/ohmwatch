// SPDX-License-Identifier: AGPL-3.0-only
// Read-only subset of the schematic audit, plus optional hardware checks. Does not run native ERC/DRC or create a repair plan.
import { parseArgs } from 'node:util';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { collectOfflineSnapshotFromProject } from '../src/collector/offlineEdaParser.ts';
import { loadEffectiveBoardPolicy } from '../src/policy/boardPolicy.ts';
import { I2C_MISSING, I2C_SIZING } from '../src/analyzer/i2cPullups.ts';
import { HARDWARE_RULES } from '../src/analyzer/hardwareDesign.ts';
import { LOGIC_MARGIN } from '../src/analyzer/logicMargin.ts';

const { values } = parseArgs({ options: { hardware: { type: 'boolean' }, project: { type: 'string' }, policy: { type: 'string' }, json: { type: 'boolean' } } });
if (!values.project) {
  console.error('node scripts/check-interfaces.mjs --project <board.epro2> [--policy <file.json>] [--hardware] [--json]');
  process.exitCode = 2;
} else {
  const snapshot = collectOfflineSnapshotFromProject(values.project);
  if (!values.hardware && snapshot.schDocumentState !== 'available') throw new Error('未解析到可用原理图。');
  const { policy } = loadEffectiveBoardPolicy({ projectPath: values.project, explicitPolicyPath: values.policy });
  const { findings, coverage } = runDeterministicAuditWithCoverage(snapshot, { policy, stages: values.hardware ? ['SCH', 'PCB'] : ['SCH'] });
  const ids = new Set([I2C_MISSING, I2C_SIZING, LOGIC_MARGIN, 'PROTO-CAN-RS485-TERMINATION']);
  if (values.hardware) for (const id of HARDWARE_RULES) ids.add(id);
  const report = {
    project: snapshot.projectName, scope: values.hardware
      ? 'Offline SCH/PCB hardware and interface subset. No native ERC/DRC or sign-off.'
      : 'Offline SCH interface subset, built-in profiles only. No native ERC/DRC or sign-off.',
    warnings: snapshot.offlineCoverageWarnings ?? [],
    rules: coverage.ruleEvaluations.filter((r) => ids.has(r.ruleId)),
    findings: findings.filter((f) => ids.has(f.ruleId)),
    waivers: (coverage.waivedFindings ?? []).filter((f) => ids.has(f.ruleId)),
  };
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(report.project, report.scope);
    for (const warning of report.warnings) console.log('WARNING', warning);
    for (const r of report.rules) console.log(r.ruleId, r.runState, JSON.stringify(r.counts), r.errorMessage ?? '');
    for (const f of report.findings) console.log(`[${f.conclusion}] ${f.title}\n${f.evidence}\n${f.suggestion}`);
    for (const w of report.waivers) console.log('WAIVED', w.ruleId, w.waiver.target, w.waiver.reason);
  }
  if (report.rules.some((r) => r.runState === 'ERROR')) process.exitCode = 2;
}
