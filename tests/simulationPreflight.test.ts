// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { runSimulationPreflight } from '../src/application/simulationPreflight.ts';
import { renderSimulationPreflight } from '../src/report/markdown.ts';
import { probeResult } from '../ui/scripts/simulationWorker.ts';

function part(designator: string, ...pins: [string, string][]) {
  return { designator, uniqueId: designator, displayName: '', partNumber: '',
    pins: pins.map(([name, net], i) => ({ name, net, number: String(i + 1) })) };
}
const regulator = {
  ...part('chip', ['GND', 'GND'], ['OUT', 'out'], ['VIN', 'in']),
  partNumber: 'HR1117V-3.3', description: '工作电压:15V;输出电压:3.3V;输出电流:1A;',
};
const led = {
  ...part('light', ['+', 'mid'], ['-', 'GND']),
  partNumber: 'YLED0603R', description: '正向压降(Vf):1.8V~2.4V;正向电流:25mA;',
};
const resistor = { ...part('feed', ['', 'mid'], ['', 'drive']), value: '2kΩ' };
function board(boardId: string, components: ProjectSnapshot['components']): ProjectSnapshot {
  return { boardId, components, nets: [], projectName: 'test', capturedAt: '', netlistSource: 'epro2_schema',
    schDrcPassed: false, schDrcStrictPassed: false, schDrcItems: [], pcbDrcState: 'skipped', pcbDrcItems: [] };
}
test('preflight solves rated HR1117 and LED separately and keeps functional status unknown', async () => {
  const report = await runSimulationPreflight({ ...board('parent', []), boards: [
    board('A', [regulator]), board('B', [led, resistor]),
  ] });
  assert.equal(report.status, 'UNKNOWN');
  const [a, b] = report.boards;
  assert.deepEqual(report.boards.map(x => x.boardId), ['A', 'B']);
  const v = a.jobs.find(j => j.refs.includes('chip'))!;
  const i = b.jobs.find(j => j.refs.includes('light'))!;
  assert.equal(v.state, 'succeeded');
  assert.ok(Math.abs(v.result!.value - 3.3) < 1e-6);
  assert.equal(i.state, 'succeeded');
  assert.ok(i.result!.value < 0 && i.result!.value > -0.025);
  assert.equal(b.coverage.classified.d, 2);
  assert.ok(!JSON.stringify(report).includes('netlist'));
});

test('preflight uses the placement resistance and discloses the different library default', async () => {
  const top = { ...part('R1', ['', '3V3'], ['', 'OUT']), value: '2k2', libraryValue: '10K' };
  const bottom = { ...part('R2', ['', 'OUT'], ['', 'GND']), value: '1 kΩ ±1%' };
  const report = await runSimulationPreflight(board('divider', [top, bottom]));
  assert.equal(report.status, 'UNKNOWN');
  const job = report.boards[0].jobs.find(j => j.mode === 'op' && j.refs.length === 2);
  assert.equal(job?.state, 'succeeded');
  assert.match(job.assumption, /假设 1 V/);
  assert.ok(Math.abs(job.result!.value - 1 / 3.2) < 1e-6);
  assert.match(renderSimulationPreflight(report), /R1 原理图 2k2.*库默认 10K/);
});

test('refusal codes survive planning and never count as ordinary skips or attempted jobs', async () => {
  const { boards } = await runSimulationPreflight({ ...board('parent', []), boards: [
    board('load', [led, { ...resistor, value: '10Ω' }]),
    board('return', [{ ...regulator, pins: part('chip', ['GND', ''], ['OUT', 'out'], ['VIN', 'in']).pins }]),
    board('order', [{ ...regulator, pins: part('chip', ['GND', 'GND'], ['VIN', 'in'], ['OUT', 'out']).pins }]),
  ] });
  assert.deepEqual(boards.map(b => b.rejected[0]?.code), ['LED_LOAD_LIMIT', 'GROUND', 'PIN_ORDER']);
  for (const b of boards) {
    assert.ok(b.rejected[0].reason);
    assert.ok(!b.skipped.some(s => s.moduleId === b.rejected[0].moduleId));
    assert.equal(b.coverage.converged.d, 0);
  }
});

test('six regulator steps, repeated physical refs and three empty pad reasons remain inspectable', async () => {
  const chip = part('chip', ['EN', ''], ['GPIO', 'data'], ['NC', '']);
  const sw = part('switcher', ['VIN', 'in'], ['SW1', 'a'], ['SW2', 'b'], ['GND', 'GND']);
  const coil = { ...part('coil', ['', 'a'], ['', 'b']), value: '1uH' };
  const snapshot = board('<PCB>', [
    { ...chip, pins: chip.pins.map((p, i) => ({ ...p, noConnect: i === 0 })) },
    sw, coil, { ...coil, uniqueId: 'coil2' },
  ]);
  snapshot.pcbPads = ['1', '2', '4'].map(pinNumber => ({
    designator: 'chip', pinNumber, net: '', xMil: 0, yMil: 0, layer: 1,
  }));
  const report = await runSimulationPreflight(snapshot);
  const [b] = report.boards;
  assert.equal(b.coverage.classified.d, 4);
  assert.deepEqual(Object.keys(b.regulatorTraces[0].steps), ['sw', 'inductor', 'feedback', 'inputCap', 'outputCap', 'output']);
  assert.deepEqual(b.emptyPads.counts, { SCHEMATIC_NC: 1, PCB_EMPTY: 1, MAPPING_MISSING_OR_AMBIGUOUS: 1 });
  const summary = renderSimulationPreflight(report);
  assert.match(summary, /&lt;PCB&gt;/);
  assert.match(summary, /稳压器追踪/);
  assert.match(summary, /SCHEMATIC_NC 1/);
});

test('probe verification rejects wrong names, invalid samples, truncated sweeps and wrong endpoints', () => {
  const job = { probe: 'v(out)', mode: 'dc' as const, netlist: '.dc V1 0 1 500m\n.end' };
  const plot = (x: number[], y: number[]) => ({ x, traces: [{ name: job.probe, y, unit: 'V' }], warnings: [] });
  assert.equal(probeResult(job, plot([0, .5, 1], [1, 2, 3])).value, 3);
  assert.throws(() => probeResult({ ...job, probe: 'absent' }, plot([], [])), /测点缺失/);
  assert.throws(() => probeResult(job, plot([0, .5, 1], [1, NaN, 3])), /有限值/);
  assert.throws(() => probeResult(job, plot([0, .5], [1, 2])), /不完整/);
  assert.throws(() => probeResult(job, plot([0, .5, .8], [1, 2, 3])), /不完整/);
  assert.throws(() => probeResult({ ...job, mode: 'op' }, plot([], [1, 2])), /工作点/);
});

test('job timeout terminates the worker, counts errors and leaves remaining jobs unattempted', async () => {
  const input = board('A', [regulator, led, resistor]);
  const [b] = (await runSimulationPreflight(input, { jobMs: 1 })).boards;
  assert.match(b.reason, /单工况求解超时/);
  assert.equal(b.counts.errors, 1);
  assert.ok(b.counts.unattempted >= 1);
  assert.equal(b.counts.succeeded, 0);
  const expired = await runSimulationPreflight(input, { totalMs: 0 });
  assert.match(expired.reason, /总时限/);
  assert.match(renderSimulationPreflight(expired), /工况收敛 UNKNOWN/);
});

const project = resolve('showcase/stm32f103-minidev/STM32F103_MiniDev_Rev2.epro2');
const gerber = resolve('showcase/stm32f103-minidev/gerber/STM32F103_MiniDev_Rev2_Gerber.zip');
function scan(dir: string, path: string, args: string[], entry = 'src/index.ts') {
  return execFileSync(process.execPath, [entry, 'scan', '--offline', '--project', path, ...args], {
    encoding: 'utf8', maxBuffer: 16e6,
    env: { ...process.env, OHMWATCH_STATE_DIR: join(dir, 'state'), OHMWATCH_ALLOWED_ROOTS: process.cwd() },
  });
}

test('quick offline CLI shares JSON, Markdown and terminal evidence, while Gerber and deep mode stay explicit', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ohm-preflight-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const md = join(dir, 'audit.md');
  const args = ['--sim-preflight'];
  const result = JSON.parse(scan(dir, project, [...args, '--json', '--out-md', md])).simulationPreflight;
  assert.equal(result.scope, '离线局部直流/电路预检（非整板功能/实板硬件签核）');
  assert.ok(result.boards[0].counts.succeeded > 0);
  assert.ok(result.boards[0].counts.outOfScope > 0);
  const summary = renderSimulationPreflight(result);
  assert.ok(readFileSync(md, 'utf8').includes(summary));
  assert.ok(scan(dir, project, args).includes(summary));
  const bare = JSON.parse(scan(dir, gerber, [...args, '--json'])).simulationPreflight;
  assert.equal(bare.status, 'UNKNOWN');
  assert.match(bare.reason, /缺少原理图/);
  const invalid = spawnSync(process.execPath, ['src/index.ts', 'scan', '--mode', 'deep', ...args], { encoding: 'utf8' });
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr + invalid.stdout, /仅支持 quick/);
});

test('CLI without worker assets preserves default output and degrades only on explicit request', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ohm-missing-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync('src', join(dir, 'src'), { recursive: true });
  cpSync('package.json', join(dir, 'package.json'));
  const entry = join(dir, 'src/index.ts');
  const off = JSON.parse(scan(dir, project, ['--json'], entry));
  assert.ok(!('simulationPreflight' in off));
  const on = JSON.parse(scan(dir, project, ['--json', '--sim-preflight'], entry));
  assert.equal(on.simulationPreflight.status, 'UNKNOWN');
  assert.match(on.simulationPreflight.reason, /缺少预检求解资源/);
  assert.deepEqual(on.summary, off.summary);
});
