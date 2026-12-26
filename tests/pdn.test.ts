// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { diagnosePdnWorkerFailure, probePdnPython, simulatePdn } from '../src/analyzer/pdn/run.ts';

const net = 'VDD';
const scene = {
  boardId: 'board-A',
  pcbRouting: { totalTraceSegments: 1, totalVias: 0, copperLayerCount: 2 },
  pcbOutlinePaths: [{ kind: 'rect', xMil: 0, yMil: 0, widthMil: 600, heightMil: 300 }],
  pcbVias: [],
  pcbCopperAreas: [],
  pcbPads: ['L1', 'U1'].map((designator, i) => ({
    net,
    designator,
    pinNumber: '1',
    xMil: 100 + i * 400,
    yMil: 150,
    layer: 1,
    padWidthMil: 20,
    padHeightMil: 20,
    shape: 'rect',
  })),
  pcbTraceSegments: [{ net, layer: 1, x1Mil: 100, y1Mil: 150, x2Mil: 500, y2Mil: 150, widthMil: 20 }],
} as unknown as ProjectSnapshot;
const c = {
  net,
  sources: ['L1.1'],
  loadsA: { 'U1.1': 1 },
  limitsMv: { 'U1.1': [750, 850] },
  supplyMv: 800,
  accuracyPct: 1,
  returnMohm: 1,
  copperC: 20,
  zMm: [0, 1.5],
  copperUm: [35, 35],
  platingUm: 18,
  meshMm: 0.1,
  dynamic: {
    fraction: 0.5,
    slewAUs: 10,
    delayUs: 0.5,
    sourceUf: 40,
    loadUf: 20,
    pathNh: 1,
    localNh: 0.2,
    sourceEsrMohm: 2,
    loadEsrMohm: 2,
    inductorNh: 220,
    vinMv: 4500,
  },
  thermal: { ambientC: 25, h: 25, limitC: 80, heatSources: [] },
};
test('PDN rejects multi-board scope and truncated geometry before starting Python', async () => {
  for (const s of [
    { ...scene, boards: [scene] },
    { ...scene, pcbTraceSegments: [] },
  ])
    assert.equal((await simulatePdn(s, c)).status, 'UNKNOWN');
});

test('PDN Python probe and failure diagnostics distinguish launch failure, missing package, and version mismatch', () => {
  const missingBin = probePdnPython('nonexistent-ohmwatch-python-bin-99999');
  assert.equal(missingBin.ok, false);
  assert.equal(missingBin.kind, 'interpreter_launch_failed');
  assert.match(missingBin.reason, /interpreter launch failed|解释器启动失败/i);

  const launchDiag = diagnosePdnWorkerFailure(
    Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }),
    '',
    'python3',
  );
  assert.match(launchDiag, /interpreter launch failed|解释器启动失败/i);

  const missingPkgDiag = diagnosePdnWorkerFailure(
    Object.assign(new Error('exit 1'), { code: 1 } as unknown as NodeJS.ErrnoException),
    'Traceback (most recent call last):\nModuleNotFoundError: No module named \'shapely\'\n',
    'python3',
  );
  assert.match(missingPkgDiag, /shapely/);
  assert.match(missingPkgDiag, /pip install -r src\/analyzer\/pdn\/requirements\.txt/);

  const mismatchDiag = diagnosePdnWorkerFailure(
    Object.assign(new Error('exit 1'), { code: 1 } as unknown as NodeJS.ErrnoException),
    'Python dependency version mismatch: numpy==1.26.4 (need >=2.1,<3)\n',
    'python3',
  );
  assert.match(mismatchDiag, /version mismatch|版本不符/i);
  assert.match(mismatchDiag, /pip install -r src\/analyzer\/pdn\/requirements\.txt/);

  const timeoutDiag = diagnosePdnWorkerFailure(
    Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' as const }),
    '',
    'python3',
  );
  assert.match(timeoutDiag, /timed out|超时/i);
});
const probe = probePdnPython();
const skip = probe.ok ? false : probe.reason;
test('PDN voltage drop, energy, charge and thermal screening stay independent', { skip }, async () => {
  const r = await simulatePdn(scene, c);
  assert.ok('dc' in r, JSON.stringify(r));
  const { dc, dynamic, thermal, evidence } = r as Record<string, any>;
  // 20 squares at 35 um. Allow for the finite contacts at the ends.
  assert.ok(Math.abs(dc.lossMw - 20 / 58 / 0.035) < 0.6);
  assert.ok(Math.abs(dc.pins[0].dropMv - dc.lossMw - 1) < 1e-6);
  assert.equal(dc.status, 'SIM_PASS');
  assert.ok(dynamic.up.extremeMv < dynamic.down.extremeMv);
  assert.ok(thermal.peakC > 25 && thermal.grid.length === 2);
  const b = (await simulatePdn(scene, {
    ...c,
    dynamic: { ...c.dynamic, delayUs: 9 },
    thermal: { ...c.thermal, limitC: 25.01 },
  })) as Record<string, any>;
  assert.equal(b.dynamic.status, 'SIM_RISK');
  assert.equal(b.thermal.status, 'SIM_RISK');
  assert.notEqual(b.evidence.inputHash, evidence.inputHash);
  const missing = (await simulatePdn(scene, { ...c, dynamic: undefined, thermal: undefined })) as Record<string, any>;
  assert.equal(missing.dynamic.status, 'UNKNOWN');
  assert.equal(missing.thermal.status, 'UNKNOWN');
  assert.equal(missing.dc.status, 'SIM_PASS');
});
test('PDN cannot pass disconnected loads or unknown plating', { skip }, async () => {
  const pads = scene.pcbPads!.map((p) => (p.designator === 'U1' ? { ...p, layer: 2 } : p));
  assert.equal((await simulatePdn({ ...scene, pcbPads: pads }, c)).status, 'UNKNOWN');
  assert.equal((await simulatePdn(scene, { ...c, platingUm: null })).status, 'UNKNOWN');
});

test('PDN closed loop follows feedback, tracks both limits and rejects invalid configuration', { skip }, async () => {
  const controller = {
    type: 'cot-psm',
    kpAPerMv: 0.1,
    kiAPerMvUs: 0.024,
    peakA: 7.7,
    valleyA: 6.5,
    highMohm: 11,
    lowMohm: 10.5,
    dcrMohm: 5.8,
    frequencyMHz: 2.4,
    latencyNs: 30,
    stepNs: 2,
    bandMv: 8,
    recoverUs: 20,
    phase: 0,
  };
  const run = async (overrides: Record<string, unknown>) =>
    (await simulatePdn(scene, {
      ...c,
      sense: 'L1.1',
      dynamic: { ...c.dynamic, controller: { ...controller, ...overrides } },
    })) as Record<string, any>;
  const a = await run({});
  assert.equal(a.dynamic.model, 'cot-psm', JSON.stringify(a.dynamic));
  assert.equal(a.dynamic.status, 'SIM_PASS');
  assert.ok(a.dynamic.up.peakA > 1 && a.dynamic.up.recoveryUs != null);
  assert.ok(a.dynamic.up.extremeMv < 800 && a.dynamic.down.extremeMv > 800);
  const b = await run({ stepNs: 1 });
  assert.ok(Math.abs(b.dynamic.up.extremeMv - a.dynamic.up.extremeMv) < 1);
  const staged = await run({ steps: 2, pauseUs: 8 });
  assert.ok(staged.dynamic.up.samples.at(-1)[0] > a.dynamic.up.samples.at(-1)[0] + 7);
  const limited = await run({ peakA: 0.6, valleyA: 0.45 });
  assert.equal(limited.dynamic.status, 'SIM_RISK');
  assert.equal(limited.dynamic.currentLimit, true);
  const incomplete = await run({ kpAPerMv: null });
  assert.equal(incomplete.dynamic.status, 'UNKNOWN');
  assert.equal(incomplete.dc.status, 'SIM_PASS');
});
