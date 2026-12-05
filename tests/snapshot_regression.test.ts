import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { renderScanMarkdown } from '../src/report/markdown.ts';

/**
 * P1-35: Real-fixture offline regression tests using real snapshots dumped from
 * EasyEDA Pro (lceda-pro.exe) on case1, case2, and case3. Runs in offline CI without EDA.
 */
for (const caseId of ['case1-555-charger', 'case2-mcu-board', 'case3-buck-power']) {
  test(`P1-35 snapshot regression: ${caseId} real LCEDA snapshot reproduces all ground-truth deterministic rules`, () => {
    const caseDir = join(process.cwd(), 'examples', caseId);
    const snapshot = JSON.parse(readFileSync(join(caseDir, 'snapshot.json'), 'utf-8')) as ProjectSnapshot;
    const gt = JSON.parse(readFileSync(join(caseDir, 'ground-truth.json'), 'utf-8')) as {
      expectedDeterministicRules: string[];
    };

    const { findings, coverage } = runDeterministicAuditWithCoverage(snapshot, { projectRootDir: caseDir });
    const actualIds = new Set(findings.map((f) => f.ruleId));

    for (const expectedRule of gt.expectedDeterministicRules) {
      assert.ok(actualIds.has(expectedRule), `${caseId}: real snapshot missing expected rule ${expectedRule}`);
    }
    assert.ok(Array.isArray(coverage.unknownRailNets));
    assert.ok(Array.isArray(coverage.unknownSupplySpecs));
    assert.ok(Array.isArray(coverage.unknownCapRated));
  });
}

test('3.6 & 3.1: coverage telemetry and semanticError degrade cleanly into Markdown report', () => {
  const md = renderScanMarkdown({
    tool: 'OhmWatch',
    version: '0.6.0',
    mode: 'eprj3-readonly-stage',
    project: {
      name: 'Coverage_Test',
      capturedAt: '2026-12-05T00:00:00.000Z',
      netlistSource: 'jlceda_netlist_v2',
      formatValidationProblems: 0,
      componentCount: 3,
      netCount: 2,
      schDrcPassed: true,
      schDrcStrictPassed: true,
      schDrcItemCount: 0,
      pcbDrcState: 'clean',
      pcbDrcCount: 0,
    },
    semanticModel: null,
    semanticError: 'TIMEOUT: upstream unreachable',
    coverage: {
      unknownRailNets: ['VCC', 'V_SYS'],
      unknownSupplySpecs: ['U5:TBD'],
      unknownCapRated: ['C9'],
    },
    summary: {
      total: 0,
      deterministicCount: 0,
      semanticCount: 0,
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      autoFixable: 0,
    },
    findings: [],
  });

  assert.match(md, /AI 语义层未执行/);
  assert.match(md, /TIMEOUT: upstream unreachable/);
  assert.match(md, /评估覆盖范围与盲区声明/);
  assert.match(md, /VCC, V_SYS/);
});
