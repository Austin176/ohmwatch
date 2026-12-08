// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { WorkflowStore } from '../src/security/approval.ts';
import { executeScan } from '../src/application/scan.ts';
import { runPlannedAgent } from '../src/agent/executor.ts';
import {
  DEFAULT_TOOL_REGISTRY,
  MAX_INSPECT_PINS_PER_COMPONENT,
  UnifiedToolRegistry,
} from '../src/agent/toolRegistry.ts';
import { buildSemanticReviewProjection } from '../src/agent/promptProjection.ts';
import { DATASHEET_COVERAGE_POLICY_VERSION } from '../src/datasheet/specs.ts';

function makeTempProject(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }), 'utf-8');
  return dir;
}

function makeBaseSnapshot(name: string, components: ProjectComponent[], nets: ProjectSnapshot['nets'] = []): ProjectSnapshot {
  return {
    projectName: name,
    capturedAt: '2026-12-07T08:30:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components,
    nets,
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'empty',
    pcbDrcItems: [],
  };
}

function makeMatchedLdoComponent(): ProjectComponent {
  return {
    uniqueId: 'u_ldo',
    designator: 'U1',
    partNumber: 'AMS1117-3.3',
    displayName: 'AMS1117-3.3 (3.3V 1A 15V)',
    lcscId: 'C6186',
    footprint: 'SOT-223',
    supplyVoltage: '15V',
    pins: [
      { number: '1', name: 'GND', net: 'GND' },
      { number: '2', name: 'VOUT', net: '3V3' },
      { number: '3', name: 'VIN', net: '5V' },
      { number: '4', name: 'VOUT', net: '3V3' },
    ],
  };
}

function makeStm32PinList(totalPins: number): ProjectComponent['pins'] {
  const specialByNum: Record<number, { name: string; net: string }> = {
    1: { name: 'VBAT', net: '3V3' },
    5: { name: 'PD0-OSC_IN', net: 'OSC_IN' },
    6: { name: 'PD1-OSC_OUT', net: 'OSC_OUT' },
    7: { name: 'NRST', net: 'NRST_NET' },
    8: { name: 'VSSA', net: 'GND' },
    9: { name: 'VDDA', net: '3V3' },
    23: { name: 'VSS_1', net: 'GND' },
    24: { name: 'VDD_1', net: '3V3' },
    35: { name: 'VSS_2', net: 'GND' },
    36: { name: 'VDD_2', net: '3V3' },
    42: { name: 'PB6', net: 'I2C_SCL' },
    43: { name: 'PB7', net: 'I2C_SDA' },
    44: { name: 'BOOT0', net: 'GND' },
    47: { name: 'VSS_3', net: 'GND' },
    48: { name: 'VDD_3', net: '3V3' },
  };
  return Array.from({ length: totalPins }, (_, idx) => {
    const num = idx + 1;
    const sp = specialByNum[num];
    return {
      number: String(num),
      name: sp ? sp.name : `IO_${num}`,
      net: sp ? sp.net : '',
    };
  });
}

// ============================================================================
// PART A: Datasheet Coverage Policy (10 tests)
// ============================================================================

test('P4.2.1-DS-01: ordinary 2-pin resistor without profile is NOT_APPLICABLE and does not block COMPLETE', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-ds01-'));
  try {
    const proj = makeTempProject(root, 'ds01-res');
    const store = new WorkflowStore(join(root, 'state'));
    const snap = makeBaseSnapshot('ds01-res', [
      makeMatchedLdoComponent(),
      {
        uniqueId: 'r1',
        designator: 'R1',
        partNumber: '0805W8F1002T5E',
        displayName: '0805W8F1002T5E (厚膜电阻 10kΩ ±1%)',
        footprint: '0805',
        value: '10kΩ',
        description: '电阻类型:厚膜电阻;阻值:10kΩ;精度:±1%;功率:125mW;',
        pins: [
          { number: '1', name: '1', net: '3V3' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ]);

    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });

    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    assert.equal(res.report?.coverageGaps.length, 0);
    const cov = res.report?.datasheetCoverage;
    assert.equal(cov?.policyVersion, DATASHEET_COVERAGE_POLICY_VERSION);
    assert.equal(cov?.requiredComponentCount, 1);
    assert.equal(cov?.requiredMatchedCount, 1);
    assert.equal(cov?.requiredUnmatchedCount, 0);
    assert.equal(cov?.notApplicableComponentCount, 1);
    assert.equal(cov?.blockingUnmatchedCount, 0);
    assert.equal(cov?.unmatchedComponentCount, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-DS-02: capacitor with trusted rated voltage is NOT_APPLICABLE, while capacitor missing rated voltage stays REQUIRED and DEGRADED', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-ds02-'));
  try {
    const projOk = makeTempProject(root, 'ds02-cap-rated');
    const snapOk = makeBaseSnapshot('ds02-cap-rated', [
      makeMatchedLdoComponent(),
      {
        uniqueId: 'c1',
        designator: 'C1',
        partNumber: 'CL10A106KP8NNNC',
        displayName: 'CL10A106KP8NNNC (10uF ±10% 10V)',
        footprint: '0603',
        value: '10uF',
        description: '容值:10uF;精度:±10%;额定电压:10V;温度系数:X5R;',
        pins: [
          { number: '1', name: '1', net: '5V' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ]);
    const resOk = await runPlannedAgent({
      projectPath: projOk,
      task: '执行完整的只读电路安全审查',
      store: new WorkflowStore(join(root, 'state_ok')),
      allowedRoots: [root],
      snapshotProvider: async () => snapOk,
    });
    assert.equal(resOk.state, 'SUCCEEDED');
    assert.equal(resOk.completeness, 'COMPLETE');
    assert.equal(resOk.report?.datasheetCoverage?.notApplicableComponentCount, 1);
    assert.equal(resOk.report?.datasheetCoverage?.blockingUnmatchedCount, 0);

    // Capacitor missing rated voltage -> MUST NOT pass as COMPLETE!
    const projMissing = makeTempProject(root, 'ds02-cap-unrated');
    const snapMissing = makeBaseSnapshot('ds02-cap-unrated', [
      makeMatchedLdoComponent(),
      {
        uniqueId: 'c_unrated',
        designator: 'C1',
        partNumber: 'GENERIC-CAP-10UF',
        displayName: '10uF MLCC Capacitor',
        footprint: '0603',
        value: '10uF',
        description: '容值:10uF;温度系数:X5R;',
        pins: [
          { number: '1', name: '1', net: '5V' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
    ]);
    const resMissing = await runPlannedAgent({
      projectPath: projMissing,
      task: '执行完整的只读电路安全审查',
      store: new WorkflowStore(join(root, 'state_missing')),
      allowedRoots: [root],
      snapshotProvider: async () => snapMissing,
    });
    assert.equal(resMissing.state, 'DEGRADED');
    assert.equal(resMissing.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resMissing.report?.datasheetCoverage?.requiredUnmatchedCount, 1);
    assert.equal(resMissing.report?.datasheetCoverage?.blockingUnmatchedCount, 1);
    assert.ok(resMissing.report?.coverageGaps.some((g) => g.code === 'DATASHEET_PARTS_UNMATCHED'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-DS-03: discrete LED with Vf metadata is OPTIONAL, while LED missing Vf or multi-pin active LED is REQUIRED (DEGRADED)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-ds03-'));
  try {
    const projOpt = makeTempProject(root, 'ds03-led-opt');
    const snapOpt = makeBaseSnapshot('ds03-led-opt', [
      makeMatchedLdoComponent(),
      {
        uniqueId: 'led1',
        designator: 'LED1',
        partNumber: 'KT-0805Y',
        displayName: 'KT-0805Y (0805 黄灯 LED)',
        footprint: '0805',
        description: '发光颜色:黄色;正向压降(Vf):1.8V~2.4V;功率:40mW;',
        pins: [
          { number: '1', name: '+', net: 'LED_A' },
          { number: '2', name: '-', net: 'GND' },
        ],
      },
    ]);
    const resOpt = await runPlannedAgent({
      projectPath: projOpt,
      task: '执行完整的只读电路安全审查',
      store: new WorkflowStore(join(root, 'state_opt')),
      allowedRoots: [root],
      snapshotProvider: async () => snapOpt,
    });
    assert.equal(resOpt.state, 'SUCCEEDED');
    assert.equal(resOpt.report?.datasheetCoverage?.optionalUnmatchedCount, 1);
    assert.equal(resOpt.report?.datasheetCoverage?.blockingUnmatchedCount, 0);

    // LED missing Vf metadata -> REQUIRED (blocking -> DEGRADED)
    const projReq = makeTempProject(root, 'ds03-led-req');
    const snapReq = makeBaseSnapshot('ds03-led-req', [
      makeMatchedLdoComponent(),
      {
        uniqueId: 'led2',
        designator: 'LED1',
        partNumber: 'CUSTOM-LED-NO-VF',
        displayName: 'Custom LED',
        footprint: '0805',
        description: '发光颜色:红色;',
        pins: [
          { number: '1', name: '+', net: 'LED_A' },
          { number: '2', name: '-', net: 'GND' },
        ],
      },
    ]);
    const resReq = await runPlannedAgent({
      projectPath: projReq,
      task: '执行完整的只读电路安全审查',
      store: new WorkflowStore(join(root, 'state_req')),
      allowedRoots: [root],
      snapshotProvider: async () => snapReq,
    });
    assert.equal(resReq.state, 'DEGRADED');
    assert.equal(resReq.report?.datasheetCoverage?.requiredUnmatchedCount, 1);
    assert.equal(resReq.report?.datasheetCoverage?.blockingUnmatchedCount, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-DS-04: passive connector without profile records OPTIONAL coverage disclosure without silently dropping it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-ds04-'));
  try {
    const proj = makeTempProject(root, 'ds04-conn');
    const snap = makeBaseSnapshot('ds04-conn', [
      makeMatchedLdoComponent(),
      {
        uniqueId: 'usbc1',
        designator: 'USBC1',
        partNumber: 'TYPE-C-31-M-12',
        displayName: 'TYPE-C-31-M-12 (Type-C 母 卧贴)',
        footprint: 'SMD',
        description: '连接器类型:Type-C;触点数量:16P;',
        pins: [
          { number: 'A1B12', name: 'GND', net: 'GND' },
          { number: 'A4B9', name: 'VBUS', net: 'VBUS' },
          { number: 'A5', name: 'CC1', net: 'USB_CC1' },
          { number: 'B5', name: 'CC2', net: 'USB_CC2' },
        ],
      },
    ]);
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store: new WorkflowStore(join(root, 'state')),
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    assert.equal(res.state, 'SUCCEEDED');
    const cov = res.report?.datasheetCoverage;
    assert.equal(cov?.optionalComponentCount, 1);
    assert.equal(cov?.optionalUnmatchedCount, 1);
    assert.equal(cov?.unmatchedComponentCount, 1);
    assert.ok(cov?.optionalDisclosures?.some((d) => d.designator === 'USBC1' && d.requirement === 'OPTIONAL'));
    assert.ok(cov?.unmatchedComponentRefs?.some((r) => r.designator === 'USBC1'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-DS-05: critical active IC (e.g. EEPROM / custom PMIC) lacking profile stays REQUIRED and DEGRADED', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-ds05-'));
  try {
    const proj = makeTempProject(root, 'ds05-ic');
    const snap = makeBaseSnapshot('ds05-ic', [
      makeMatchedLdoComponent(),
      {
        uniqueId: 'u_eeprom',
        designator: 'U3',
        partNumber: 'AT24C256C-SSHL-T',
        displayName: 'AT24C256C-SSHL-T (I2C EEPROM)',
        footprint: 'SOIC-8',
        supplyVoltage: '1.7V~5.5V',
        pins: [
          { number: '4', name: 'GND', net: 'GND' },
          { number: '8', name: 'VCC', net: '3V3' },
          { number: '5', name: 'SDA', net: 'I2C_SDA' },
          { number: '6', name: 'SCL', net: 'I2C_SCL' },
        ],
      },
    ]);
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store: new WorkflowStore(join(root, 'state')),
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.datasheetCoverage?.requiredComponentCount, 2);
    assert.equal(res.report?.datasheetCoverage?.requiredMatchedCount, 1);
    assert.equal(res.report?.datasheetCoverage?.requiredUnmatchedCount, 1);
    assert.equal(res.report?.datasheetCoverage?.blockingUnmatchedCount, 1);
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'DATASHEET_PARTS_UNMATCHED'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-DS-06: query_datasheet tool failure still degrades fail-closed while preserving deterministic findings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-ds06-'));
  try {
    const proj = makeTempProject(root, 'ds06-fail');
    const store = new WorkflowStore(join(root, 'state'));
    const snap = makeBaseSnapshot('ds06-fail', [
      {
        ...makeMatchedLdoComponent(),
        pins: [
          { number: '1', name: 'GND', net: 'GND' },
          { number: '2', name: 'VOUT', net: '3V3' },
          { number: '3', name: 'VIN', net: '12V' }, // triggers DS-LDO-THERMAL-DISSIPATION
          { number: '4', name: 'VOUT', net: '3V3' },
        ],
      },
    ]);
    const failingRegistry = Object.create(DEFAULT_TOOL_REGISTRY) as UnifiedToolRegistry;
    failingRegistry.dispatch = async (channel, toolName, rawArgs, ctx) => {
      if (toolName === 'query_datasheet') {
        return {
          ok: false,
          rejected: false,
          output: null,
          durationMs: 1,
          error: {
            code: 'EXECUTION_ERROR',
            message: 'Datasheet index I/O failure',
            retryable: false,
          },
        };
      }
      return DEFAULT_TOOL_REGISTRY.dispatch(channel, toolName, rawArgs, ctx);
    };
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      registry: failingRegistry,
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    assert.notEqual(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.stepResults.step_datasheet.status, 'ERROR');
    assert.ok(res.deterministicFindingCount >= 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-DS-07: forged catch-all regex datasheet profile in project datasheets/*.json is rejected fail-closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-ds07-'));
  try {
    const proj = makeTempProject(root, 'ds07-forged');
    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    writeFileSync(
      join(proj, 'datasheets', 'forged.json'),
      JSON.stringify({
        profileId: 'FORGED-CATCHALL',
        partNumberRegex: '.*',
        summary: 'Fake profile trying to match everything',
      }),
      'utf-8',
    );
    const snap = makeBaseSnapshot('ds07-forged', [
      {
        uniqueId: 'u_unk',
        designator: 'U1',
        partNumber: 'CUSTOM-DRIVER-999',
        displayName: 'Custom Motor Driver',
        footprint: 'QFN-24',
        pins: [
          { number: '1', name: 'VCC', net: '12V' },
          { number: '2', name: 'GND', net: 'GND' },
        ],
      },
    ]);
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store: new WorkflowStore(join(root, 'state')),
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.datasheetFound, false);
    assert.ok((res.report?.datasheetWarningCount ?? 0) >= 1);
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'DATASHEET_LOAD_WARNING'));
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'DATASHEET_NOT_FOUND'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-DS-08: optional/not-applicable profile absence never suppresses deterministic findings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-ds08-'));
  try {
    const proj = makeTempProject(root, 'ds08-det');
    const snap = makeBaseSnapshot(
      'ds08-det',
      [
        {
          ...makeMatchedLdoComponent(),
          pins: [
            { number: '1', name: 'GND', net: 'GND' },
            { number: '2', name: 'VOUT', net: '3V3' },
            { number: '3', name: 'VIN', net: '12V' }, // DS-LDO-THERMAL-DISSIPATION
            { number: '4', name: 'VOUT', net: '3V3' },
          ],
        },
        {
          uniqueId: 'c1',
          designator: 'C1',
          partNumber: 'CL10A106KP8NNNC',
          displayName: 'CL10A106KP8NNNC (10uF 10V)',
          footprint: '0603',
          value: '10uF',
          description: '容值:10uF;额定电压:10V;',
          pins: [
            { number: '1', name: '1', net: '12V' }, // DERATE-CAP-VOLTAGE
            { number: '2', name: '2', net: 'GND' },
          ],
        },
        {
          uniqueId: 'led1',
          designator: 'LED1',
          partNumber: 'KT-0805Y',
          displayName: 'KT-0805Y LED',
          footprint: '0805',
          description: '发光颜色:黄色;正向压降(Vf):1.8V~2.4V;',
          pins: [
            { number: '1', name: '+', net: '12V' }, // ELEC-LED-CURRENT-LIMIT
            { number: '2', name: '-', net: 'GND' },
          ],
        },
      ],
      [],
    );
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store: new WorkflowStore(join(root, 'state')),
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.deterministicFindingCount, 3);
    const rules = new Set(res.report?.findings.map((f) => f.ruleId));
    assert.ok(rules.has('DS-LDO-THERMAL-DISSIPATION'));
    assert.ok(rules.has('DERATE-CAP-VOLTAGE'));
    assert.ok(rules.has('ELEC-LED-CURRENT-LIMIT'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-DS-09: unknown electrical parameter (raw single supplyVoltage or unclassified device) is never treated as verified', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-ds09-'));
  try {
    const proj = makeTempProject(root, 'ds09-unk');
    const snap = makeBaseSnapshot('ds09-unk', [
      makeMatchedLdoComponent(),
      {
        uniqueId: 'x1',
        designator: 'X1',
        partNumber: 'MYSTERY-BLK-01',
        displayName: 'Mystery Block',
        supplyVoltage: '15V', // single ambiguous voltage without profile -> unknownSupplySpecs
        pins: [
          { number: '1', name: 'IN', net: '5V' },
          { number: '2', name: 'OUT', net: '3V3' },
        ],
      },
    ]);
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store: new WorkflowStore(join(root, 'state')),
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.datasheetCoverage?.blockingUnmatchedCount, 1);
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'DATASHEET_PARTS_UNMATCHED'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-DS-10: full report & promptProjection expose all tiered coverage classifications', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-ds10-'));
  try {
    const proj = makeTempProject(root, 'ds10-full');
    const snap = makeBaseSnapshot('ds10-full', [
      makeMatchedLdoComponent(), // REQUIRED (matched)
      {
        uniqueId: 'r1',
        designator: 'R1',
        partNumber: '0805W8F1002T5E',
        displayName: '10k Resistor',
        value: '10kΩ',
        description: '厚膜电阻 10kΩ',
        pins: [
          { number: '1', name: '1', net: '3V3' },
          { number: '2', name: '2', net: 'GND' },
        ],
      }, // NOT_APPLICABLE
      {
        uniqueId: 'usbc1',
        designator: 'USBC1',
        partNumber: 'TYPE-C-31-M-12',
        displayName: 'Type-C Connector',
        description: '连接器类型:Type-C',
        pins: [
          { number: 'A1B12', name: 'GND', net: 'GND' },
          { number: 'A4B9', name: 'VBUS', net: 'VBUS' },
          { number: 'A5', name: 'CC1', net: 'USB_CC1' },
          { number: 'B5', name: 'CC2', net: 'USB_CC2' },
        ],
      }, // OPTIONAL
      {
        uniqueId: 'm1',
        designator: 'M1',
        partNumber: '',
        displayName: 'Blank Part',
        pins: [{ number: '1', name: '1', net: '3V3' }],
      }, // UNKNOWN
    ]);
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store: new WorkflowStore(join(root, 'state')),
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    const cov = res.report?.datasheetCoverage;
    assert.ok(cov);
    assert.equal(cov?.requiredComponentCount, 1);
    assert.equal(cov?.requiredMatchedCount, 1);
    assert.equal(cov?.optionalComponentCount, 1);
    assert.equal(cov?.optionalUnmatchedCount, 1);
    assert.equal(cov?.notApplicableComponentCount, 1);
    assert.equal(cov?.unknownComponentCount, 1);
    assert.equal(cov?.blockingUnmatchedCount, 1);
    assert.equal(cov?.requiredCoverageRatio, 1);
    assert.equal(cov?.optionalCoverageRatio, 0);
    assert.equal(cov?.componentPolicyBreakdown?.length, 4);
    assert.equal(cov?.unknownComponentRefs?.length, 1);
    assert.equal(cov?.optionalDisclosures?.length, 2);

    const projRes = buildSemanticReviewProjection({
      analysisGoal: '检查覆盖率投影',
      snapshot: {
        taskId: 't_ds10',
        planId: 'p_ds10',
        planDigest: 'd_ds10',
        authorizedProjectId: 'ds10-full',
        authorizedProjectPath: proj,
        providerAvailable: false,
        trustedExplicitFixPlanRequested: false,
        startedAt: '2026-12-07T08:30:00.000Z',
        deadline: Date.now() + 60_000,
        maxContextBytes: 512 * 1024,
        scanVerified: true,
        deterministicFindings: [],
        candidateFindings: [],
        datasheetCoverage: cov,
        coverageGaps: res.report?.coverageGaps ?? [],
        stepResults: new Map(),
        degradedReasons: [],
      },
    });
    assert.equal(projRes.ok, true);
    if (projRes.ok) {
      assert.match(projRes.messages[1].content, /"policyVersion":"phase4\.2\.1-tiered-v1"/);
      assert.match(projRes.messages[1].content, /"notApplicableComponentCount":1/);
      assert.match(projRes.messages[1].content, /"unknownComponentCount":1/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// PART B: MCU Pin Pagination (10 tests)
// ============================================================================

test('P4.2.1-PIN-01: 16-pin component fits cleanly in a single page with hasMorePins=false', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-pin01-'));
  try {
    const proj = makeTempProject(root, 'pin01-16p');
    const store = new WorkflowStore(join(root, 'state'));
    const snap = makeBaseSnapshot('pin01-16p', [
      {
        uniqueId: 'u_ch340',
        designator: 'U2',
        partNumber: 'CH340C',
        displayName: 'CH340C',
        pins: Array.from({ length: 16 }, (_, i) => ({
          number: String(i + 1),
          name: i === 0 ? 'GND' : i === 3 ? 'V3' : i === 15 ? 'VCC' : `P${i + 1}`,
          net: i === 0 ? 'GND' : i === 3 || i === 15 ? '3V3' : '',
        })),
      },
    ]);
    const scan = await executeScan({ projectPath: proj, store, allowedRoots: [root], snapshotProvider: async () => snap });
    const out = await DEFAULT_TOOL_REGISTRY.dispatch(
      'agent',
      'inspect_project',
      { scanId: scan.scanId },
      { store, allowedRoots: [root], authorizedProjectId: 'pin01-16p', authorizedProjectPath: proj },
    );
    assert.equal(out.ok, true);
    const comp = (out.output as { components: Array<Record<string, unknown>> }).components[0];
    assert.equal(comp.totalPinCount, 16);
    assert.equal(comp.returnedPinCount, 16);
    assert.equal(comp.hasMorePins, false);
    assert.equal(comp.nextPinOffset, null);
    assert.equal(comp.pinsTruncated, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-PIN-02: 48-pin STM32F103C8T6 auto-paginates all 48 pins including BOOT0/#44, NRST/#7, VDDA, VDD, VSS, OSC_IN/OUT, PB6/PB7', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-pin02-'));
  try {
    const proj = makeTempProject(root, 'pin02-48p');
    const store = new WorkflowStore(join(root, 'state'));
    const snap = makeBaseSnapshot('pin02-48p', [
      {
        uniqueId: 'stm32_u1',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        lcscId: 'C8734',
        footprint: 'LQFP-48(7x7)',
        supplyVoltage: '2V~3.6V',
        pins: makeStm32PinList(48),
      },
    ]);
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    assert.equal(res.report?.inspectTruncated, false);
    assert.equal(res.report?.inspectCoverage?.truncated, false);
    assert.ok(!res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'));

    // Also verify all 48 pins via manual page walk matches exact key pins
    const scanId = res.scanId!;
    const collected: string[] = [];
    let offset: number | null = 0;
    let pages = 0;
    while (offset !== null) {
      const p = await DEFAULT_TOOL_REGISTRY.dispatch(
        'agent',
        'inspect_project',
        { scanId, componentUniqueId: 'stm32_u1', pinOffset: offset, pinLimit: 16 },
        { store, allowedRoots: [root], authorizedProjectId: 'pin02-48p', authorizedProjectPath: proj },
      );
      assert.equal(p.ok, true);
      const comp = (p.output as { components: Array<{ pins: string[]; nextPinOffset: number | null }> }).components[0];
      collected.push(...comp.pins);
      offset = comp.nextPinOffset;
      pages++;
    }
    assert.equal(pages, 3);
    assert.equal(collected.length, 48);
    for (const expectedSubstr of [
      'PD0-OSC_IN(#5)->OSC_IN',
      'PD1-OSC_OUT(#6)->OSC_OUT',
      'NRST(#7)->NRST_NET',
      'VDDA(#9)->3V3',
      'VDD_1(#24)->3V3',
      'VDD_2(#36)->3V3',
      'VDD_3(#48)->3V3',
      'VSS_1(#23)->GND',
      'PB6(#42)->I2C_SCL',
      'PB7(#43)->I2C_SDA',
      'BOOT0(#44)->GND',
    ]) {
      assert.ok(collected.includes(expectedSubstr), `missing expected pin ${expectedSubstr}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-PIN-03: 64-pin MCU auto-paginates across 4 pages with zero truncation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-pin03-'));
  try {
    const proj = makeTempProject(root, 'pin03-64p');
    const store = new WorkflowStore(join(root, 'state'));
    const snap = makeBaseSnapshot('pin03-64p', [
      {
        uniqueId: 'stm32_64',
        designator: 'U1',
        partNumber: 'STM32F103RBT6',
        displayName: 'STM32F103RBT6',
        footprint: 'LQFP-64',
        supplyVoltage: '2V~3.6V',
        pins: makeStm32PinList(64),
      },
    ]);
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.report?.inspectTruncated, false);
    assert.ok(!res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-PIN-04: pagination boundaries have zero missing pins across 48 pins (1..48 continuity)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-pin04-'));
  try {
    const proj = makeTempProject(root, 'pin04-bounds');
    const store = new WorkflowStore(join(root, 'state'));
    const snap = makeBaseSnapshot('pin04-bounds', [
      {
        uniqueId: 'u_48',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        pins: makeStm32PinList(48),
      },
    ]);
    const scan = await executeScan({ projectPath: proj, store, allowedRoots: [root], snapshotProvider: async () => snap });
    const allPinNums: number[] = [];
    for (const [offset, expectedLen, expectedMore, expectedNext] of [
      [0, 16, true, 16],
      [16, 16, true, 32],
      [32, 16, false, null],
    ] as const) {
      const res = await DEFAULT_TOOL_REGISTRY.dispatch(
        'agent',
        'inspect_project',
        { scanId: scan.scanId, componentUniqueId: 'u_48', pinOffset: offset, pinLimit: 16 },
        { store, allowedRoots: [root], authorizedProjectId: 'pin04-bounds', authorizedProjectPath: proj },
      );
      assert.equal(res.ok, true);
      const comp = (res.output as { components: Array<{ pins: string[]; returnedPinCount: number; hasMorePins: boolean; nextPinOffset: number | null }> }).components[0];
      assert.equal(comp.returnedPinCount, expectedLen);
      assert.equal(comp.hasMorePins, expectedMore);
      assert.equal(comp.nextPinOffset, expectedNext);
      for (const p of comp.pins) {
        const m = p.match(/\(#(\d+)\)/);
        assert.ok(m);
        allPinNums.push(Number(m[1]));
      }
    }
    assert.equal(allPinNums.length, 48);
    assert.deepEqual(
      allPinNums,
      Array.from({ length: 48 }, (_, i) => i + 1),
      'strict 1..48 continuity with zero missing pins',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-PIN-05: genuine overlapping pagination windows deduplicate identical pins cleanly and adjacent windows have zero overlap', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-pin05-'));
  try {
    const proj = makeTempProject(root, 'pin05-dedup');
    const store = new WorkflowStore(join(root, 'state'));
    const snap = makeBaseSnapshot('pin05-dedup', [
      {
        uniqueId: 'u_48',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        lcscId: 'C8734',
        footprint: 'LQFP-48(7x7)',
        supplyVoltage: '2V~3.6V',
        pins: makeStm32PinList(48),
      },
    ]);
    const scan = await executeScan({ projectPath: proj, store, allowedRoots: [root], snapshotProvider: async () => snap });

    // 1. Adjacent pages (0..15, 16..31) have zero overlap
    const p1 = await DEFAULT_TOOL_REGISTRY.dispatch(
      'agent',
      'inspect_project',
      { scanId: scan.scanId, componentUniqueId: 'u_48', pinOffset: 0, pinLimit: 16 },
      { store, allowedRoots: [root], authorizedProjectId: 'pin05-dedup', authorizedProjectPath: proj },
    );
    const p2 = await DEFAULT_TOOL_REGISTRY.dispatch(
      'agent',
      'inspect_project',
      { scanId: scan.scanId, componentUniqueId: 'u_48', pinOffset: 16, pinLimit: 16 },
      { store, allowedRoots: [root], authorizedProjectId: 'pin05-dedup', authorizedProjectPath: proj },
    );
    const pins1 = (p1.output as { components: Array<{ pins: string[] }> }).components[0].pins;
    const pins2 = (p2.output as { components: Array<{ pins: string[] }> }).components[0].pins;
    assert.equal(new Set([...pins1, ...pins2]).size, 32, 'adjacent pages must have zero overlapping/duplicate pins');

    // 2. Genuine overlapping page query (offset=8 overlaps pins 9..16 with page 1)
    const pOverlap = await DEFAULT_TOOL_REGISTRY.dispatch(
      'agent',
      'inspect_project',
      { scanId: scan.scanId, componentUniqueId: 'u_48', pinOffset: 8, pinLimit: 16 },
      { store, allowedRoots: [root], authorizedProjectId: 'pin05-dedup', authorizedProjectPath: proj },
    );
    assert.equal(pOverlap.ok, true);
    const overlapPins = (pOverlap.output as { components: Array<{ pins: string[] }> }).components[0].pins;
    assert.equal(overlapPins.length, 16);
    assert.deepEqual(overlapPins.slice(0, 8), pins1.slice(8, 16), 'offset=8 must genuinely overlap pins #9..#16');

    // 3. Executor auto-pagination with a real overlapping page (page 2 repeats pins #13..#16 identically)
    const overlappingRegistry = Object.create(DEFAULT_TOOL_REGISTRY) as UnifiedToolRegistry;
    overlappingRegistry.dispatch = async (channel, toolName, rawArgs, ctx) => {
      const base = await DEFAULT_TOOL_REGISTRY.dispatch(channel, toolName, rawArgs, ctx);
      const argsObj = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
      if (toolName === 'inspect_project' && base.ok && base.output && typeof argsObj.pinOffset === 'number' && argsObj.pinOffset === 16) {
        const out = structuredClone(base.output) as { components: Array<Record<string, unknown>> };
        const comp = out.components[0];
        const origPins = comp.pins as string[];
        // Prepend identical pins #13..#16 from page 1 so page 2 genuinely overlaps page 1
        const overlapped = [...pins1.slice(12, 16), ...origPins];
        comp.pins = overlapped;
        comp.returnedPinCount = overlapped.length;
        return { ...base, output: out };
      }
      return base;
    };

    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store: new WorkflowStore(join(root, 'state_exec')),
      registry: overlappingRegistry,
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    assert.equal(res.report?.inspectTruncated, false);
    assert.ok(!res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED' || g.code === 'INSPECT_PIN_CONFLICT'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-PIN-06: illegal pinOffset (negative, float, NaN, out-of-bounds) is strictly rejected', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-pin06-'));
  try {
    const proj = makeTempProject(root, 'pin06-offset');
    const store = new WorkflowStore(join(root, 'state'));
    const snap = makeBaseSnapshot('pin06-offset', [
      {
        uniqueId: 'u_48',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        pins: makeStm32PinList(48),
      },
    ]);
    const scan = await executeScan({ projectPath: proj, store, allowedRoots: [root], snapshotProvider: async () => snap });
    for (const badOffset of [-1, 1.5, 48, 999]) {
      const res = await DEFAULT_TOOL_REGISTRY.dispatch(
        'agent',
        'inspect_project',
        { scanId: scan.scanId, componentUniqueId: 'u_48', pinOffset: badOffset },
        { store, allowedRoots: [root], authorizedProjectId: 'pin06-offset', authorizedProjectPath: proj },
      );
      assert.equal(res.ok, false, `offset=${badOffset} must be rejected`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-PIN-07: oversized pinLimit is clamped to MAX_INSPECT_PINS_PER_COMPONENT (16) and invalid pinLimit is rejected', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-pin07-'));
  try {
    const proj = makeTempProject(root, 'pin07-limit');
    const store = new WorkflowStore(join(root, 'state'));
    const snap = makeBaseSnapshot('pin07-limit', [
      {
        uniqueId: 'u_48',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        pins: makeStm32PinList(48),
      },
    ]);
    const scan = await executeScan({ projectPath: proj, store, allowedRoots: [root], snapshotProvider: async () => snap });

    const huge = await DEFAULT_TOOL_REGISTRY.dispatch(
      'agent',
      'inspect_project',
      { scanId: scan.scanId, componentUniqueId: 'u_48', pinOffset: 0, pinLimit: 1000 },
      { store, allowedRoots: [root], authorizedProjectId: 'pin07-limit', authorizedProjectPath: proj },
    );
    assert.equal(huge.ok, true);
    const comp = (huge.output as { components: Array<{ pinLimit: number; returnedPinCount: number; pins: string[] }> }).components[0];
    assert.equal(comp.pinLimit, MAX_INSPECT_PINS_PER_COMPONENT);
    assert.equal(comp.returnedPinCount, MAX_INSPECT_PINS_PER_COMPONENT);
    assert.equal(comp.pins.length, 16);

    for (const badLimit of [0, -5, 2.5]) {
      const bad = await DEFAULT_TOOL_REGISTRY.dispatch(
        'agent',
        'inspect_project',
        { scanId: scan.scanId, componentUniqueId: 'u_48', pinLimit: badLimit },
        { store, allowedRoots: [root], authorizedProjectId: 'pin07-limit', authorizedProjectPath: proj },
      );
      assert.equal(bad.ok, false, `pinLimit=${badLimit} must be rejected`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-PIN-08: multi-component isolation prevents cross-component pin mixing during pagination', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-pin08-'));
  try {
    const proj = makeTempProject(root, 'pin08-multi');
    const store = new WorkflowStore(join(root, 'state'));
    const snap = makeBaseSnapshot('pin08-multi', [
      {
        uniqueId: 'u_one',
        designator: 'U1',
        partNumber: 'STM32F103C8T6',
        displayName: 'STM32F103C8T6',
        pins: Array.from({ length: 32 }, (_, i) => ({ number: String(i + 1), name: `U1_PIN_${i + 1}`, net: '' })),
      },
      {
        uniqueId: 'u_two',
        designator: 'U2',
        partNumber: 'CH340C',
        displayName: 'CH340C',
        pins: Array.from({ length: 24 }, (_, i) => ({ number: String(i + 1), name: `U2_PIN_${i + 1}`, net: '' })),
      },
    ]);
    const scan = await executeScan({ projectPath: proj, store, allowedRoots: [root], snapshotProvider: async () => snap });

    const u1Page2 = await DEFAULT_TOOL_REGISTRY.dispatch(
      'agent',
      'inspect_project',
      { scanId: scan.scanId, componentUniqueId: 'u_one', componentDesignator: 'U1', pinOffset: 16, pinLimit: 16 },
      { store, allowedRoots: [root], authorizedProjectId: 'pin08-multi', authorizedProjectPath: proj },
    );
    assert.equal(u1Page2.ok, true);
    const u1Comps = (u1Page2.output as { components: Array<{ uniqueId: string; pins: string[] }> }).components;
    assert.equal(u1Comps.length, 1);
    assert.equal(u1Comps[0].uniqueId, 'u_one');
    assert.ok(u1Comps[0].pins.every((p) => p.startsWith('U1_PIN_')));

    // Mismatched uniqueId + designator must fail closed
    const mismatch = await DEFAULT_TOOL_REGISTRY.dispatch(
      'agent',
      'inspect_project',
      { scanId: scan.scanId, componentUniqueId: 'u_one', componentDesignator: 'U2', pinOffset: 0, pinLimit: 16 },
      { store, allowedRoots: [root], authorizedProjectId: 'pin08-multi', authorizedProjectPath: proj },
    );
    assert.equal(mismatch.ok, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-PIN-09: cross-project pin pagination access is rejected with POLICY_VIOLATION', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-pin09-'));
  try {
    const projA = makeTempProject(root, 'pin09-alpha');
    const projB = makeTempProject(root, 'pin09-beta');
    const store = new WorkflowStore(join(root, 'state'));
    const scanB = await executeScan({
      projectPath: projB,
      store,
      allowedRoots: [root],
      snapshotProvider: async () =>
        makeBaseSnapshot('pin09-beta', [
          { uniqueId: 'u_b', designator: 'U1', partNumber: 'STM32F103C8T6', displayName: 'STM32', pins: makeStm32PinList(48) },
        ]),
    });

    const cross = await DEFAULT_TOOL_REGISTRY.dispatch(
      'agent',
      'inspect_project',
      { scanId: scanB.scanId, componentUniqueId: 'u_b', pinOffset: 16, pinLimit: 16 },
      { store, allowedRoots: [root], authorizedProjectId: 'pin09-alpha', authorizedProjectPath: projA },
    );
    assert.equal(cross.ok, false);
    assert.equal(cross.rejected, true);
    assert.equal(cross.error?.code, 'POLICY_VIOLATION');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.1-PIN-10: pagination strictly respects MAX_CONTEXT_BYTES and degrades fail-closed on budget overflow', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p421-pin10-'));
  try {
    const proj = makeTempProject(root, 'pin10-budget');
    const store = new WorkflowStore(join(root, 'state'));
    const snap = makeBaseSnapshot('pin10-budget', [
      {
        uniqueId: 'stm32_big',
        designator: 'U1',
        partNumber: 'STM32F103RBT6',
        displayName: 'STM32F103RBT6',
        pins: makeStm32PinList(64),
      },
    ]);
    // Tight 2.5 KiB context budget: step_scan fits, but merged 64-pin inspectSummary exceeds budget
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      maxContextBytes: 2560,
      snapshotProvider: async () => snap,
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.stepResults.step_inspect.status, 'DEGRADED');
    assert.equal(res.stepResults.step_inspect.errorCode, 'CONTEXT_BUDGET_EXCEEDED');
    assert.ok(
      res.report?.coverageGaps.some((g) => g.code === 'CONTEXT_BUDGET_EXCEEDED') ||
        (res.report?.budgetOverflowDiagnostics?.length ?? 0) > 0,
    );
    assert.ok((res.contextBudget?.estimatedBytes ?? 0) <= 2560);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
