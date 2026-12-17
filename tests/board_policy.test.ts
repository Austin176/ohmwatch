// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { executePlanFix } from '../src/application/planFix.ts';
import { renderScanMarkdown } from '../src/report/markdown.ts';
import { WorkflowStore } from '../src/security/approval.ts';
import {
  clonePresetPolicy,
  loadEffectiveBoardPolicy,
  profileBoardFromSnapshot,
  validateBoardPolicy,
} from '../src/policy/boardPolicy.ts';

function makeTempProject(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }), 'utf-8');
  return dir;
}

function makePolicyTestSnapshot(): ProjectSnapshot {
  const components: ProjectSnapshot['components'] = [
    {
      uniqueId: 'u_stm32',
      designator: 'U1',
      partNumber: 'STM32F103C8T6',
      displayName: 'STM32F103C8T6',
      footprint: 'LQFP-48',
      pins: [
        { number: '1', name: 'VDD', net: '+3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
        { number: '44', name: 'BOOT0', net: '' },
        { number: '42', name: 'PB6', net: 'I2C1_SCL' },
        { number: '43', name: 'PB7', net: 'I2C1_SDA' },
        { number: '30', name: 'PA9', net: 'UART1_TX' },
        { number: '31', name: 'PA10', net: 'UART1_RX' },
      ],
    },
    {
      uniqueId: 'u_ch340',
      designator: 'U2',
      partNumber: 'CH340C',
      displayName: 'CH340C',
      footprint: 'SOP-16',
      pins: [
        { number: '16', name: 'VCC', net: '+5V' },
        { number: '1', name: 'GND', net: 'GND' },
        { number: '4', name: 'V3', net: 'NET_V3_CAP' },
        { number: '2', name: 'TXD', net: 'UART1_RX' },
        { number: '3', name: 'RXD', net: 'UART1_TX' },
      ],
    },
    {
      uniqueId: 'c_v3',
      designator: 'C1',
      partNumber: 'CL05B104KO5NNNC',
      displayName: '100nF 16V',
      footprint: 'C0603',
      value: '100nF',
      ratedVoltage: '16V',
      pins: [
        { number: '1', name: '1', net: 'NET_V3_CAP' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      uniqueId: 'c_10v',
      designator: 'C2',
      partNumber: 'CL10A106MO8NNNC',
      displayName: '10uF 16V',
      footprint: 'C0603',
      value: '10uF',
      ratedVoltage: '16V',
      partClass: 'Extended Part',
      lcscId: 'C999999',
      pins: [
        { number: '1', name: '1', net: 'VIN_10V' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
  ];

  const netMap = new Map<string, ProjectSnapshot['nets'][number]['pins']>();
  for (const c of components) {
    for (const p of c.pins) {
      if (!p.net) continue;
      if (!netMap.has(p.net)) netMap.set(p.net, []);
      netMap.get(p.net)!.push({
        uniqueId: c.uniqueId,
        designator: c.designator,
        pinNumber: p.number,
        pinName: p.name,
      });
    }
  }

  return {
    projectName: 'policy-test-board',
    capturedAt: '2026-12-08T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components,
    nets: [...netMap.entries()].map(([name, pins]) => ({ name, pins })),
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
  };
}

test('POL-01: validateBoardPolicy blocks globally disabling hard safety floor rules, wildcard waivers, and invalid derating bounds', () => {
  const badFloor = validateBoardPolicy({
    schemaVersion: 1,
    disabledRules: ['ELEC-DIODE-POLARITY-REVERSED'],
  });
  assert.equal(badFloor.ok, false);
  assert.ok(badFloor.errors.some((e) => e.includes('HARD_FLOOR_DISABLE_FORBIDDEN')));

  const badWaiver = validateBoardPolicy({
    schemaVersion: 1,
    waivers: [{ ruleId: 'ELEC-CROSS-VOLTAGE-DOMAIN', target: '*', reason: 'ok' }],
  });
  assert.equal(badWaiver.ok, false);
  assert.ok(badWaiver.errors.some((e) => e.includes('通配符')));
  assert.ok(badWaiver.errors.some((e) => e.includes('reason')));

  const badDerate = validateBoardPolicy({
    schemaVersion: 1,
    rules: { capDeratingFactor: 0.9 },
  });
  assert.equal(badDerate.ok, false);
  assert.ok(badDerate.errors.some((e) => e.includes('capDeratingFactor')));

  const valid = validateBoardPolicy({
    schemaVersion: 1,
    preset: 'sensor-breakout',
    waivers: [
      {
        ruleId: 'ELEC-CROSS-VOLTAGE-DOMAIN',
        target: 'UART1_RX',
        reason: 'STM32F103 PA10 is 5V-Tolerant (FT) per DS5319 Table 5',
      },
    ],
  });
  assert.equal(valid.ok, true);
  assert.equal(valid.policy?.rules.i2cPullupPolicy, 'external-on-host');
});

test('POL-02: deterministic board profiler recommends power-industrial on 24V board and sensor-breakout on I2C sensor board', () => {
  const power24v: ProjectSnapshot = {
    ...makePolicyTestSnapshot(),
    nets: [
      ...makePolicyTestSnapshot().nets,
      { name: '+24V', pins: [] },
    ],
  };
  const recPower = profileBoardFromSnapshot(power24v);
  assert.equal(recPower.recommendedPreset, 'power-industrial');
  assert.equal(recPower.suggestedPolicy.rules.capDeratingFactor, 2.0);

  const sensorSnap: ProjectSnapshot = {
    projectName: 'bmp280-breakout',
    capturedAt: '2026-12-08T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components: [
      {
        uniqueId: 'u_bmp',
        designator: 'U1',
        partNumber: 'BMP280',
        displayName: 'BMP280 Pressure Sensor',
        footprint: 'LGA-8',
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '2', name: 'VDD', net: '+3V3' },
          { number: '3', name: 'SCL', net: 'I2C_SCL' },
          { number: '4', name: 'SDA', net: 'I2C_SDA' },
        ],
      },
    ],
    nets: [
      { name: 'I2C_SCL', pins: [{ uniqueId: 'u_bmp', designator: 'U1', pinNumber: '3', pinName: 'SCL' }] },
      { name: 'I2C_SDA', pins: [{ uniqueId: 'u_bmp', designator: 'U1', pinNumber: '4', pinName: 'SDA' }] },
      { name: '+3V3', pins: [{ uniqueId: 'u_bmp', designator: 'U1', pinNumber: '2', pinName: 'VDD' }] },
    ],
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
  };
  const recSensor = profileBoardFromSnapshot(sensorSnap);
  assert.equal(recSensor.recommendedPreset, 'sensor-breakout');
  assert.equal(recSensor.suggestedPolicy.rules.i2cPullupPolicy, 'external-on-host');
});

test('POL-03: policy modulates derating factor (1.5x vs 2.0x), I2C pull-up, SMT extended warning, and transparent per-net waivers', () => {
  const snap = makePolicyTestSnapshot();

  // Default 1.5x: C2 (16V on 10V) PASSES (16 >= 15), I2C pullup & SMT extended FIRE
  const defRes = runDeterministicAuditWithCoverage(snap, {
    policy: clonePresetPolicy('mcu-mainboard'),
  });
  assert.ok(!defRes.findings.some((f) => f.ruleId === 'DERATE-CAP-VOLTAGE'));
  assert.ok(defRes.findings.some((f) => f.ruleId === 'PROTO-I2C-MISSING-PULLUP'));
  assert.ok(defRes.findings.some((f) => f.ruleId === 'DFM-JLCPCB-SMT-EXTENDED'));

  // power-industrial (2.0x): C2 (16V on 10V) NOW FIRES (16 < 20)!
  const indRes = runDeterministicAuditWithCoverage(snap, {
    policy: clonePresetPolicy('power-industrial'),
  });
  assert.ok(indRes.findings.some((f) => f.ruleId === 'DERATE-CAP-VOLTAGE' && f.designators.includes('C2')));

  // sensor-breakout: skips PROTO-I2C-MISSING-PULLUP cleanly
  const senRes = runDeterministicAuditWithCoverage(snap, {
    policy: clonePresetPolicy('sensor-breakout'),
  });
  assert.ok(!senRes.findings.some((f) => f.ruleId === 'PROTO-I2C-MISSING-PULLUP'));

  // hand-solder-proto + scoped waiver on UART1_RX: skips SMT extended, waives UART1_RX ONLY, keeps UART1_TX active, surfaces waiver in Markdown!
  const hsPolicy = clonePresetPolicy('hand-solder-proto');
  hsPolicy.waivers = [
    {
      ruleId: 'ELEC-CROSS-VOLTAGE-DOMAIN',
      target: 'UART1_RX',
      reason: 'STM32 PA10 is 5V-Tolerant (FT) per ST DS5319',
    },
  ];
  const hsRes = runDeterministicAuditWithCoverage(snap, { policy: hsPolicy });
  assert.ok(!hsRes.findings.some((f) => f.ruleId === 'DFM-JLCPCB-SMT-EXTENDED'));
  assert.ok(!hsRes.findings.some((f) => f.ruleId === 'ELEC-CROSS-VOLTAGE-DOMAIN' && f.nets.includes('UART1_RX')));
  assert.ok(hsRes.findings.some((f) => f.ruleId === 'ELEC-CROSS-VOLTAGE-DOMAIN' && f.nets.includes('UART1_TX')));
  assert.equal(hsRes.coverage.waivedFindings?.length, 1);

  const md = renderScanMarkdown({
    tool: 'OhmWatch',
    version: '0.6.1',
    mode: 'eprj3-readonly-stage',
    project: {
      name: snap.projectName,
      capturedAt: snap.capturedAt,
      netlistSource: snap.netlistSource,
      formatValidationProblems: 0,
      componentCount: snap.components.length,
      netCount: snap.nets.length,
      schDrcPassed: true,
      schDrcItemCount: 0,
      pcbDrcState: 'clean',
      pcbDrcCount: 0,
    },
    semanticModel: null,
    coverage: hsRes.coverage,
    activePolicy: { policy: hsPolicy, source: 'preset', presetName: 'hand-solder-proto' },
    summary: {
      total: hsRes.findings.length,
      deterministicCount: hsRes.findings.length,
      semanticCount: 0,
      critical: 0,
      high: 0,
      medium: 0,
      low: 0,
      autoFixable: 0,
    },
    findings: hsRes.findings,
  });
  assert.match(md, /当前生效板型策略/);
  assert.match(md, /已人工豁免告警/);
  assert.match(md, /STM32 PA10 is 5V-Tolerant/);
});

test('POL-04: auto-discovered ohmwatch.policy.json drives planFix autofix knobs (0402, 2.2k, safe-zone-only) and CLI flags override policy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-pol-plan-'));
  try {
    const srcDir = makeTempProject(root, 'proj-fc');
    const store = new WorkflowStore(join(root, 'state'));
    // Write auto-discovered compact-fc policy inside project directory
    writeFileSync(
      join(srcDir, 'ohmwatch.policy.json'),
      JSON.stringify(clonePresetPolicy('compact-fc'), null, 2),
      'utf-8',
    );

    const loaded = loadEffectiveBoardPolicy({ projectPath: srcDir });
    assert.equal(loaded.source, 'auto-file');
    assert.equal(loaded.policy.autofix.i2cPullupValue, '2.2k');

    const planFc = await executePlanFix({
      projectPath: srcDir,
      store,
      scanOptions: {
        allowedRoots: [root],
        snapshotProvider: async () => makePolicyTestSnapshot(),
      },
    });
    const i2cOp = planFc.operations.find((op) => op.kind === 'add_i2c_pullup');
    assert.ok(i2cOp && i2cOp.kind === 'add_i2c_pullup');
    assert.equal(i2cOp.passiveRole, 'res_2k2');
    assert.equal(i2cOp.part.package, '0402');
    assert.equal(i2cOp.part.lcscId, 'C25879');

    const boot0Op = planFc.operations.find((op) => op.kind === 'attach_pin_passive' && op.pinName === 'BOOT0');
    assert.ok(boot0Op && boot0Op.kind === 'attach_pin_passive');
    assert.equal(boot0Op.placementMode, 'safe-zone-only');

    // Explicit CLI --pkg 0805 overrides policy's 0402 -> C17520 (2.2kΩ 0805)!
    const planOverride = await executePlanFix({
      projectPath: srcDir,
      store,
      preferredPackage: '0805',
      scanOptions: {
        allowedRoots: [root],
        snapshotProvider: async () => makePolicyTestSnapshot(),
      },
    });
    const i2cOverride = planOverride.operations.find((op) => op.kind === 'add_i2c_pullup');
    assert.ok(i2cOverride && i2cOverride.kind === 'add_i2c_pullup');
    assert.equal(i2cOverride.part.package, '0805');
    assert.equal(i2cOverride.part.lcscId, 'C17520');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('I2C sizing: omit an out-of-range preset from the repair plan without silently substituting a part', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-pol-sizing-'));
  try {
    const projectPath = makeTempProject(root, 'board');
    const store = new WorkflowStore(join(root, 'state'));
    const policy = clonePresetPolicy('mcu-mainboard');
    policy.operatingConditions = { i2cBusSpeedKhz: { I2C1_SDA: 400, I2C1_SCL: 100 }, i2cBusCapPf: { I2C1_SDA: 100, I2C1_SCL: 100 } };
    const plan = await executePlanFix({ projectPath, store, policy, scanOptions: {
      allowedRoots: [root], snapshotProvider: async () => makePolicyTestSnapshot(),
    } });
    assert.deepEqual(plan.operations.filter((op) => op.kind === 'add_i2c_pullup').map((op) => op.targetNet), ['I2C1_SCL']);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
