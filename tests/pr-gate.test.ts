import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { evaluate, scanProject } from '../templates/lceda-pr/ohmwatch-gate.mts';

const gate = 'templates/lceda-pr/ohmwatch-gate.mts';
function scan(project: string) {
  return execFileSync(process.execPath, ['src/index.ts', 'scan', '--project', project, '--offline', '--json'],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}
function exitFor(json: string) {
  const file = join(mkdtempSync(join(tmpdir(), 'gate-test-')), 'report.json');
  writeFileSync(file, json);
  return spawnSync(process.execPath, [gate, '--report', file]).status;
}

test('case1 CLI succeeds and the gate blocks all seven expected defects', () => {
  const json = process.env.CASE1_REPORT ? readFileSync(process.env.CASE1_REPORT, 'utf8')
    : scan('examples/case1-555-charger');
  const report = JSON.parse(json);
  const failures = report.findings.filter((row: { conclusion: string }) => row.conclusion === 'FAIL');
  assert.deepEqual(failures.map((row: { ruleId: string }) => row.ruleId).sort(), [
    'DS-NE555-RESET-FLOAT', 'DS-TP4056-PROG-OPEN', 'ELEC-IC-UNCONNECTED-POWER',
    'ELEC-ISOLATED-COMPONENT', 'ELEC-LED-CURRENT-LIMIT', 'ELEC-POWER-VOLTAGE-RANGE',
    'PROTO-USBC-CC-PULLDOWN',
  ]);
  assert.equal(evaluate(json).failed, true);
  assert.equal(exitFor(json), 1);
});

test('Rev2 archive requires review but has no blocking conclusion', () => {
  const json = scan('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2');
  assert.equal(evaluate(json).review, true);
  assert.equal(exitFor(json), 0);
});

function sample(conclusion: string) {
  return {
    tool: 'OhmWatch', mode: 'offline-readonly', findings: [], summary: { total: 0 },
    coverage: { ruleEvaluations: [{ conclusion, runState: 'COMPLETED' }], engineeringResults: [],
      stageSummaries: { SCH: { runState: 'COMPLETED', conclusion: 'PASS' } } },
  };
}

test('zero findings cannot mask rule failures or manual review', () => {
  assert.equal(evaluate(JSON.stringify(sample('FAIL'))).failed, true);
  for (const status of ['RISK', 'UNKNOWN']) {
    assert.deepEqual(evaluate(JSON.stringify(sample(status))), { failed: false, review: true, total: 0 });
  }
  assert.equal(evaluate(JSON.stringify(sample('PASS'))).review, false);
});

test('scanner nonzero exit blocks even with valid stdout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gate-cli-'));
  const cli = join(dir, 'scanner.mjs');
  writeFileSync(cli, 'console.log(JSON.stringify(' + JSON.stringify(sample('PASS')) + ')); process.exitCode = 2;');
  assert.throws(() => scanProject(cli, join(dir, 'board.epro2')), { status: 2 });
});

test('invalid JSON, schema, status and execution errors fail closed', () => {
  const broken = sample('PASS');
  broken.coverage.stageSummaries.SCH.runState = 'ERROR';
  for (const json of ['{', '{}', JSON.stringify(sample('OK')), JSON.stringify(broken)]) {
    assert.throws(() => evaluate(json));
    assert.equal(exitFor(json), 1);
  }
  assert.equal(spawnSync(process.execPath, [gate, 'missing-repo', 'missing-cli', 'base', 'head'],
    { env: { ...process.env, GITHUB_STEP_SUMMARY: join(mkdtempSync(join(tmpdir(), 'gate-')), 'summary') } }).status, 1);
});
