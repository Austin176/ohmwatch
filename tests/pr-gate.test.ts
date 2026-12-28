import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { evaluate, reviewPR, scanProject } from '../templates/lceda-pr/ohmwatch-gate.mts';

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

test('case1 gate blocks five failures and keeps unconfirmed VBUS and CC checks UNKNOWN', () => {
  const json = process.env.CASE1_REPORT ? readFileSync(process.env.CASE1_REPORT, 'utf8')
    : scan('examples/case1-555-charger');
  const report = JSON.parse(json);
  const failures = report.findings.filter((row: { conclusion: string }) => row.conclusion === 'FAIL');
  assert.deepEqual(failures.map((row: { ruleId: string }) => row.ruleId).sort(), [
    'DS-NE555-RESET-FLOAT', 'DS-TP4056-PROG-OPEN', 'ELEC-IC-UNCONNECTED-POWER',
    'ELEC-ISOLATED-COMPONENT', 'ELEC-POWER-VOLTAGE-RANGE',
  ]);
  const unknown = report.findings.filter((row: { conclusion: string }) => row.conclusion === 'UNKNOWN');
  assert.deepEqual(unknown.map((row: { ruleId: string }) => row.ruleId).sort(), [
    'ELEC-CROSS-VOLTAGE-DOMAIN', 'ELEC-LED-CURRENT-LIMIT', 'ELEC-POWER-COVERAGE-NOTICE',
    'ELEC-POWER-VOLTAGE-RANGE', 'PROTO-USBC-CC-PULLDOWN',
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
    const { details, ...decision } = evaluate(JSON.stringify(sample(status)));
    assert.deepEqual(decision, { failed: false, review: true, total: 0 });
    assert.ok(details.includes(status + '=1'));
  }
  assert.equal(evaluate(JSON.stringify(sample('PASS'))).review, false);
});

test('rule totals keep N/A and unexecuted rules separate from the stage verdict', () => {
  const report = sample('NOT_APPLICABLE');
  report.coverage.ruleEvaluations.push({ runState: 'NOT_RUN', conclusion: 'NOT_RUN' });
  const result = evaluate(JSON.stringify(report));
  assert.match(result.details, /PASS=0 .*UNKNOWN=0 .*N\/A=1 .*NOT_RUN=1/);
  assert.equal(result.failed, false);
  assert.equal(result.review, false); // completed SCH PASS still controls the existing review policy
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

function history() {
  const repo = mkdtempSync(join(tmpdir(), 'gate-history-'));
  const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=Test',
    '-c', 'user.email=test@example.invalid', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  mkdirSync(join(repo, 'sub', 'pages'), { recursive: true });
  const put = (name: string, data = '{}') => {
    writeFileSync(join(repo, name), data);
    git('add', '--', name);
  };
  let tip = '';
  const save = () => tip = git('commit-tree', git('write-tree'), '-m', 'fixture', ...(tip ? ['-p', tip] : []));
  const check = (base: string, status: number, cli = join(repo, 'mock.mjs')) => {
    const summary = join(repo, save() + '.md');
    assert.equal(reviewPR(repo, cli, base, tip, summary), status);
    return readFileSync(summary, 'utf8');
  };
  writeFileSync(join(repo, 'mock.mjs'), 'console.log(JSON.stringify(' + JSON.stringify(sample('PASS')) + '));');
  return { git, put, save, check };
}

test('sidecar edits and deletions use nearest HEAD ancestor once, including removed directories', () => {
  const { git, put, save, check } = history();
  put('root.eprj3');
  put('sub/board.eprj3');
  put('sub/pages/a.esch2');
  put('sub/b.epcb2');
  let base = save();
  put('sub/pages/a.esch2', 'changed');
  put('sub/b.epcb2', 'changed');
  const md = check(base, 0);
  assert.equal(md.match(/findings/g)?.length, 1);
  assert.match(md, /sub\/board.eprj3.*PASS=1.*FAIL=0.*RISK=0.*UNKNOWN=0.*N\/A=0.*NOT_RUN=0/);
  assert.match(md, /no sign-off/);
  base = save();
  put('sub/board.eprj3', 'updated');
  put('sub/b.epcb2', 'updated');
  assert.equal(check(base, 0).match(/findings/g)?.length, 1);
  base = save();
  git('update-index', '--force-remove', 'sub/pages/a.esch2');
  assert.match(check(base, 0), /sub\/board.eprj3/);
  base = save();
  git('update-index', '--force-remove', 'sub/b.epcb2');
  assert.match(check(base, 0), /sub\/board.eprj3/);
});

test('orphan and ambiguous sidecar changes block, including root-level lookup', () => {
  const { put, save, check } = history();
  let base = save();
  put('sub/a.esch2');
  assert.match(check(base, 1), /missing HEAD manifest/);
  put('one.eprj3');
  put('two.eprj3');
  base = save();
  put('sub/a.esch2', 'changed');
  assert.match(check(base, 1), /ambiguous HEAD manifest/);
});

test('PR summary quotes stable JSON code from rejected archive', () => {
  const { put, save, check } = history();
  const base = save();
  put('bad.epro2', 'invalid archive with no directory');
  assert.match(check(base, 1, 'src/index.ts'), /blocked \(EPRO2_ZIP_DIRECTORY_MISSING\)/);
});
