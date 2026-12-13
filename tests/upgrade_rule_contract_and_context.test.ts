// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { RULE_CONTRACTS, getRuleContract } from '../src/analyzer/ruleContract.ts';
import { parseCapacitanceUf, parseResistanceOhms } from '../src/analyzer/netParsers.ts';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import {
  lookupDevicesWithStatus,
  resolveDeviceIdentity,
} from '../src/datasheet/cliDeviceLookup.ts';
import { clonePresetPolicy, validateBoardPolicy } from '../src/policy/boardPolicy.ts';
import {
  addFeedbackEntry,
  buildContributionBundle,
  computeIssueFingerprint,
  renderContributionMarkdown,
  sanitizeFeedbackText,
} from '../src/policy/learnedKnowledge.ts';
import { renderScanMarkdown } from '../src/report/markdown.ts';

function makeSnapshot(
  projectName: string,
  components: ProjectComponent[],
  extra?: Partial<ProjectSnapshot>,
): ProjectSnapshot {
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
    projectName,
    capturedAt: '2026-12-09T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components,
    nets: Array.from(netMap.entries()).map(([name, pins]) => ({ name, pins })),
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
    ...extra,
  };
}

test('Rule Contract registry: L3/L4 never block tapeout by default and SHADOW rules are isolated from activeFindings', () => {
  for (const contract of RULE_CONTRACTS.values()) {
    assert.ok(contract.ruleId.length > 0);
    assert.ok(contract.ruleVersion.length > 0);
    if (contract.authority === 'L3' || contract.authority === 'L4') {
      assert.equal(
        contract.blocksTapeoutByDefault,
        false,
        `Rule ${contract.ruleId} (${contract.authority}) must NOT block tapeout by default`,
      );
    }
  }
  const fallback = getRuleContract('DS-CUSTOM-XYZ');
  assert.equal(fallback.ruleId, 'DS-CUSTOM-XYZ');

  const snap = makeSnapshot('shadow-test', [
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'NE555P',
      displayName: 'NE555P',
      pins: [
        { number: '8', name: 'VCC', net: '3V3' },
        { number: '1', name: 'GND', net: 'GND' },
        { number: '4', name: 'RESET', net: '3V3' },
      ],
    },
  ]);

  const res = runDeterministicAuditWithCoverage(snap, {
    shadowRuleIds: ['ELEC-POWER-VOLTAGE-RANGE'],
  });
  assert.equal(res.findings.some((f) => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE'), false);
  assert.equal(res.coverage.shadowFindings?.length, 1);
  assert.equal(res.coverage.shadowFindings?.[0].lifecycle, 'SHADOW');
  assert.equal(res.coverage.shadowFindings?.[0].autoFixable, false);
});

test('Cat A & E: TLC555 CMOS timer (3.3V valid) vs NE555 bipolar timer (3.3V undervoltage) & TJA1051T vs TJA1051T/3', () => {
  // TLC555 at 3.3V is valid per TI SLFS043 (2.0V~15V)
  const tlcSnap = makeSnapshot('tlc555-3v3', [
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'TLC555CDR',
      displayName: 'TLC555CDR',
      pins: [
        { number: '8', name: 'VCC', net: '3V3' },
        { number: '1', name: 'GND', net: 'GND' },
        { number: '4', name: 'RESET', net: '3V3' },
      ],
    },
  ]);
  const tlcRes = runDeterministicAuditWithCoverage(tlcSnap);
  assert.equal(tlcRes.findings.length, 0);

  // NE555 at 3.3V is undervoltage (<4.5V)
  const neSnap = makeSnapshot('ne555-3v3', [
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'NE555P',
      displayName: 'NE555P',
      pins: [
        { number: '8', name: 'VCC', net: '3V3' },
        { number: '1', name: 'GND', net: 'GND' },
        { number: '4', name: 'RESET', net: '3V3' },
      ],
    },
  ]);
  const neRes = runDeterministicAuditWithCoverage(neSnap);
  assert.ok(neRes.findings.some((f) => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE' && f.conclusion === 'FAIL'));

  // TJA1051T (non-/3) has 5V-only I/O, so direct connection to 3.3V STM32 PA3 must flag cross-domain
  const tjaSnap = makeSnapshot('tja1051-non3', [
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'STM32F103C8T6',
      displayName: 'STM32F103C8T6',
      pins: [
        { number: '1', name: 'VDD', net: '3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
        { number: '44', name: 'BOOT0', net: 'GND' },
        { number: '13', name: 'PA3', net: 'CAN_RXD' },
      ],
    },
    {
      uniqueId: 'u2',
      designator: 'U2',
      partNumber: 'TJA1051T',
      displayName: 'TJA1051T',
      pins: [
        { number: '3', name: 'VCC', net: '5V' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '4', name: 'RXD', net: 'CAN_RXD' },
      ],
    },
  ]);
  const tjaRes = runDeterministicAuditWithCoverage(tjaSnap);
  assert.ok(tjaRes.findings.some((f) => f.ruleId === 'ELEC-CROSS-VOLTAGE-DOMAIN' && f.severity === 'critical'));
});

test('Cat A & E: MOSFET generic model distinguishes AO3400A (2.5V logic) from IRF540N (10V standard) at 3.3V gate drive & checks VDS/VGS/thermal', () => {
  const mcu: ProjectComponent = {
    uniqueId: 'u1',
    designator: 'U1',
    partNumber: 'STM32F103C8T6',
    displayName: 'STM32F103C8T6',
    pins: [
      { number: '1', name: 'VDD', net: '3V3' },
      { number: '2', name: 'VSS', net: 'GND' },
      { number: '44', name: 'BOOT0', net: 'GND' },
      { number: '10', name: 'PA0', net: 'PWM_GATE' },
    ],
  };

  // AO3400A driven by 3.3V MCU through 100R gate resistor on 12V load -> PASS (vgsTestV=2.5V <= 3.3V, Vds 12V <= 30V)
  const rGate: ProjectComponent = {
    uniqueId: 'r1',
    designator: 'R1',
    partNumber: '0603WAF1000T5E',
    displayName: '100Ω',
    value: '100Ω',
    pins: [
      { number: '1', name: '1', net: 'PWM_GATE' },
      { number: '2', name: '2', net: 'MOS_G' },
    ],
  };
  const ao3400: ProjectComponent = {
    uniqueId: 'q1',
    designator: 'Q1',
    partNumber: 'AO3400A',
    displayName: 'AO3400A',
    pins: [
      { number: '1', name: 'G', net: 'MOS_G' },
      { number: '2', name: 'S', net: 'GND' },
      { number: '3', name: 'D', net: '12V' },
    ],
  };
  const passRes = runDeterministicAuditWithCoverage(makeSnapshot('mosfet-ao3400-ok', [mcu, rGate, ao3400]));
  assert.equal(passRes.findings.some((f) => f.ruleId.startsWith('DS-MOSFET-')), false);

  // IRF540N driven by 3.3V MCU -> DS-MOSFET-INSUFFICIENT-VGS (vgsTestV=10V > 3.3V)
  const irf540: ProjectComponent = {
    uniqueId: 'q1',
    designator: 'Q1',
    partNumber: 'IRF540N',
    displayName: 'IRF540N',
    pins: [
      { number: '1', name: 'G', net: 'MOS_G' },
      { number: '2', name: 'D', net: '24V' },
      { number: '3', name: 'S', net: 'GND' },
    ],
  };
  const weakGateRes = runDeterministicAuditWithCoverage(makeSnapshot('mosfet-irf540-3v3', [mcu, rGate, irf540]));
  assert.ok(weakGateRes.findings.some((f) => f.ruleId === 'DS-MOSFET-INSUFFICIENT-VGS' && f.conclusion === 'RISK'));

  // AO3400A on 48V rail -> DS-MOSFET-VDS-EXCEEDED (L0 FAIL, critical)
  const overVds: ProjectComponent = {
    ...ao3400,
    pins: [
      { number: '1', name: 'G', net: '3V3' },
      { number: '2', name: 'S', net: 'GND' },
      { number: '3', name: 'D', net: '48V' },
    ],
  };
  const vdsFail = runDeterministicAuditWithCoverage(makeSnapshot('mosfet-vds-fail', [overVds]));
  assert.ok(vdsFail.findings.some((f) => f.ruleId === 'DS-MOSFET-VDS-EXCEEDED' && f.authority === 'L0' && f.conclusion === 'FAIL'));
});

test('Cat A & E: CircuitContext derives unnamed LDO output rail, honors user operatingConditions, and checks I2C series/buffer/external exceptions', () => {
  // AMS1117-3.3 outputs to unnamed rail "VDD_CORE", feeding STM32F103 VDD and an under-rated 2.5V cap
  const ldo: ProjectComponent = {
    uniqueId: 'u1',
    designator: 'U1',
    partNumber: 'AMS1117-3.3',
    displayName: 'AMS1117-3.3',
    pins: [
      { number: '1', name: 'GND', net: 'GND' },
      { number: '2', name: 'VOUT', net: 'VDD_CORE' },
      { number: '3', name: 'VIN', net: '5V' },
    ],
  };
  const cin: ProjectComponent = {
    uniqueId: 'c1',
    designator: 'C1',
    partNumber: 'CL10A106KP8NNNC',
    displayName: '10uF 16V',
    value: '10uF',
    ratedVoltage: '16V',
    pins: [
      { number: '1', name: '1', net: '5V' },
      { number: '2', name: '2', net: 'GND' },
    ],
  };
  const capBad: ProjectComponent = {
    uniqueId: 'c2',
    designator: 'C2',
    partNumber: 'C0603X105K2R5',
    displayName: '1uF 2.5V',
    value: '1uF',
    ratedVoltage: '2.5V',
    pins: [
      { number: '1', name: '1', net: 'VDD_CORE' },
      { number: '2', name: '2', net: 'GND' },
    ],
  };

  const ctxRes = runDeterministicAuditWithCoverage(makeSnapshot('unnamed-ldo-rail', [ldo, cin, capBad]));
  assert.ok(ctxRes.coverage.derivedRails?.some((r) => r.net === 'VDD_CORE' && r.voltageV === 3.3 && r.source === 'deterministic_formula'));
  assert.ok(ctxRes.findings.some((f) => f.ruleId === 'DERATE-CAP-VOLTAGE' && f.authority === 'L0' && f.conclusion === 'FAIL'));

  // User operatingConditions: declare real LDO load 0.8A at 12V->3.3V -> Tj > 125C FAIL
  const policy = clonePresetPolicy('mcu-mainboard');
  const polRes = validateBoardPolicy({
    ...policy,
    operatingConditions: {
      ambientTempC: 40,
      componentLoads: { U1: { currentA: 0.8 } },
      externalPullups: ['EXT_I2C_SDA'],
    },
  });
  assert.equal(polRes.ok, true);
  const hotLdo: ProjectComponent = {
    ...ldo,
    pins: [
      { number: '1', name: 'GND', net: 'GND' },
      { number: '2', name: 'VOUT', net: '3V3' },
      { number: '3', name: 'VIN', net: '12V' },
    ],
  };
  const thermalRes = runDeterministicAuditWithCoverage(makeSnapshot('hot-ldo', [hotLdo, { ...cin, pins: [{ number: '1', name: '1', net: '12V' }, { number: '2', name: '2', net: 'GND' }] }]), {
    policy: polRes.policy,
  });
  assert.ok(thermalRes.findings.some((f) => f.ruleId === 'DS-LDO-THERMAL-DISSIPATION' && f.conclusion === 'FAIL'));

  // I2C with series 33R damping resistor to pull-up + externalPullups net -> 0 PROTO-I2C-MISSING-PULLUP
  const i2cSnap = makeSnapshot('i2c-series-and-ext', [
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'STM32F103C8T6',
      displayName: 'STM32F103C8T6',
      pins: [
        { number: '1', name: 'VDD', net: '3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
        { number: '44', name: 'BOOT0', net: 'GND' },
        { number: '42', name: 'PB6', net: 'I2C_SCL' },
        { number: '43', name: 'PB7', net: 'EXT_I2C_SDA' },
      ],
    },
    {
      uniqueId: 'r_ser',
      designator: 'R1',
      partNumber: '0603WAF330JT5E',
      displayName: '33Ω',
      value: '33Ω',
      pins: [
        { number: '1', name: '1', net: 'I2C_SCL' },
        { number: '2', name: '2', net: 'I2C_SCL_PU' },
      ],
    },
    {
      uniqueId: 'r_pu',
      designator: 'R2',
      partNumber: '0603WAF4701T5E',
      displayName: '4.7kΩ',
      value: '4.7kΩ',
      pins: [
        { number: '1', name: '1', net: 'I2C_SCL_PU' },
        { number: '2', name: '2', net: '3V3' },
      ],
    },
  ]);
  const i2cRes = runDeterministicAuditWithCoverage(i2cSnap, { policy: polRes.policy });
  assert.equal(i2cRes.findings.some((f) => f.ruleId === 'PROTO-I2C-MISSING-PULLUP'), false);
});

test('Cat B & D: Parameterized unit equivalence & circuit permutation/renaming invariance', () => {
  // Unit equivalence: 100nF == 0.1uF == 104; 4.7k == 4K7 == 4700
  const capA: ProjectComponent = { uniqueId: 'c1', designator: 'C1', partNumber: 'C', displayName: 'C', value: '100nF', pins: [] };
  const capB: ProjectComponent = { uniqueId: 'c2', designator: 'C2', partNumber: 'C', displayName: 'C', value: '0.1uF', pins: [] };
  const capC: ProjectComponent = { uniqueId: 'c3', designator: 'C3', partNumber: '104', displayName: '104', value: '104', pins: [] };
  assert.equal(parseCapacitanceUf(capA), 0.1);
  assert.equal(parseCapacitanceUf(capB), 0.1);
  assert.equal(parseCapacitanceUf(capC), 0.1);

  const resA: ProjectComponent = { uniqueId: 'r1', designator: 'R1', partNumber: 'R', displayName: 'R', value: '4.7kΩ', pins: [] };
  const resB: ProjectComponent = { uniqueId: 'r2', designator: 'R2', partNumber: 'R', displayName: 'R', value: '4K7', pins: [] };
  const resC: ProjectComponent = { uniqueId: 'r3', designator: 'R3', partNumber: 'R', displayName: 'R', value: '4700Ω', pins: [] };
  assert.equal(parseResistanceOhms(resA), 4700);
  assert.equal(parseResistanceOhms(resB), 4700);
  assert.equal(parseResistanceOhms(resC), 4700);

  // Equivalence invariance: reverse component order & rename non-power signal net
  const baseComps: ProjectComponent[] = [
    {
      uniqueId: 'id_u1',
      designator: 'U1',
      partNumber: 'STM32F103C8T6',
      displayName: 'STM32F103C8T6',
      pins: [
        { number: '1', name: 'VDD', net: '3V3' },
        { number: '2', name: 'VSS', net: 'GND' },
        { number: '44', name: 'BOOT0', net: 'GND' },
        { number: '13', name: 'PA3', net: 'SIG_ALPHA' },
      ],
    },
    {
      uniqueId: 'id_u2',
      designator: 'U2',
      partNumber: 'CH340C',
      displayName: 'CH340C',
      pins: [
        { number: '16', name: 'VCC', net: '5V' },
        { number: '1', name: 'GND', net: 'GND' },
        { number: '4', name: 'V3', net: 'NET_V3' },
        { number: '2', name: 'TXD', net: 'SIG_ALPHA' },
      ],
    },
    {
      uniqueId: 'id_c1',
      designator: 'C1',
      partNumber: 'CL05B104KO5NNNC',
      displayName: '100nF',
      value: '100nF',
      pins: [
        { number: '1', name: '1', net: 'NET_V3' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
  ];
  const permutedComps = [...baseComps].reverse().map((c) => ({
    ...c,
    designator: c.designator === 'U1' ? 'U99' : c.designator === 'U2' ? 'U88' : 'C77',
    pins: c.pins.map((p) => ({
      ...p,
      net: p.net === 'SIG_ALPHA' ? 'SIG_BETA' : p.net,
    })),
  }));

  const r1 = runDeterministicAuditWithCoverage(makeSnapshot('eq1', baseComps)).findings.map((f) => f.ruleId).sort();
  const r2 = runDeterministicAuditWithCoverage(makeSnapshot('eq2', permutedComps)).findings.map((f) => f.ruleId).sort();
  assert.deepEqual(r1, r2);
});

test('Cat E: CAN/RS485 diff pairs exempt from 15mm skew alert, and L4 upcharge never blocks tapeout', () => {
  const canSnap = makeSnapshot('can-skew', [], {
    pcbRouting: {
      hasRouting: true,
      copperLayerCount: 2,
      totalTraceSegments: 10,
      totalVias: 4,
      netTraces: [
        { net: 'CAN_H', segmentCount: 2, totalLengthMil: 2000, minWidthMil: 8, narrowLengthMil: 0, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 },
        { net: 'CAN_L', segmentCount: 2, totalLengthMil: 1200, minWidthMil: 8, narrowLengthMil: 0, sub5MilLengthMil: 0, sub3p5MilLengthMil: 0 },
        { net: 'SIG_1', segmentCount: 2, totalLengthMil: 500, minWidthMil: 4.5, narrowLengthMil: 100, sub5MilLengthMil: 100, sub3p5MilLengthMil: 0 },
      ],
      upchargeVias: [],
      extremeVias: [],
    },
  });
  const res = runDeterministicAuditWithCoverage(canSnap);
  assert.equal(res.findings.some((f) => f.ruleId === 'PCB-DIFF-PAIR-LENGTH-MISMATCH'), false);
  const upcharge = res.findings.find((f) => f.ruleId === 'PCB-JLCPCB-PROCESS-UPCHARGE');
  assert.ok(upcharge);
  assert.equal(upcharge.authority, 'L4');
});

test('LCSC CLI lookup: disk cache hit, offline fallback, error resilience, and exact vs fuzzy identity resolution', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'ow-cli-cache-'));
  try {
    let calls = 0;
    const invoker = async () => {
      calls += 1;
      return [
        {
          queryIndex: 0,
          lcscId: 'C8734',
          partNumber: 'STM32F103C8T6',
          manufacturer: 'STMicroelectronics',
          packageName: 'LQFP-48',
          source: 'lceda-cli' as const,
        },
      ];
    };

    const first = await lookupDevicesWithStatus([{ lcscId: 'C8734', partNumber: 'STM32F103C8T6' }], {
      cacheDir,
      invoker,
    });
    assert.equal(first.status, 'ok');
    assert.equal(calls, 1);

    const second = await lookupDevicesWithStatus([{ lcscId: 'C8734', partNumber: 'STM32F103C8T6' }], {
      cacheDir,
      invoker,
    });
    assert.equal(second.status, 'cache_hit');
    assert.equal(calls, 1);

    // Offline mode & failing invoker never throw
    const offline = await lookupDevicesWithStatus([{ partNumber: 'UNKNOWN_IC' }], {
      cacheDir,
      offlineOnly: true,
    });
    assert.equal(offline.status, 'offline');

    const errored = await lookupDevicesWithStatus([{ partNumber: 'UNKNOWN_IC' }], {
      cacheDir,
      maxRetries: 0,
      invoker: async () => {
        throw new Error('ECONNREFUSED');
      },
    });
    assert.equal(errored.status, 'error');
    assert.ok(errored.warnings[0].includes('安全降级'));

    // Identity resolution: exact vs fuzzy vs package conflict
    const comp: ProjectComponent = {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'STM32F103C8T6',
      displayName: 'STM32F103C8T6',
      lcscId: 'C8734',
      footprint: 'LQFP-48(7x7)',
      pins: [],
    };
    const exactId = resolveDeviceIdentity(comp, first.results);
    assert.equal(exactId.matchConfidence, 'exact_lcsc');
    assert.equal(exactId.eligibleForMandatoryRules, true);
    assert.equal(exactId.conflicts.length, 0);

    const fuzzyId = resolveDeviceIdentity(
      { ...comp, lcscId: undefined, partNumber: 'STM32F103' },
      first.results,
    );
    assert.equal(fuzzyId.matchConfidence, 'fuzzy_candidate');
    assert.equal(fuzzyId.eligibleForMandatoryRules, false);

    const conflictId = resolveDeviceIdentity(
      { ...comp, footprint: 'QFN-32' },
      first.results,
    );
    assert.equal(conflictId.eligibleForMandatoryRules, false);
    assert.ok(conflictId.conflicts.some((c) => c.startsWith('PACKAGE_CONFLICT')));
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('Feedback loop & Markdown report: sanitization, issue fingerprint, verbose matrix, and honest coverage disclaimer', () => {
  const fbHome = mkdtempSync(join(tmpdir(), 'ow-fb-test-'));
  try {
    const rawText = 'Error at C:\\Users\\Alice\\secret_board\\proj.epro2 with sk-1234567890abcdef and alice@corp.com';
    const sanitized = sanitizeFeedbackText(rawText);
    assert.equal(sanitized.includes('Alice'), false);
    assert.equal(sanitized.includes('sk-1234567890abcdef'), false);
    assert.equal(sanitized.includes('alice@corp.com'), false);

    const fp1 = computeIssueFingerprint({
      kind: 'false_positive',
      ruleId: 'ELEC-CROSS-VOLTAGE-DOMAIN',
      partNumbers: ['STM32F103C8T6', 'CH340C'],
      pinNames: ['PA10'],
    });
    const fp2 = computeIssueFingerprint({
      kind: 'false_positive',
      ruleId: 'ELEC-CROSS-VOLTAGE-DOMAIN',
      partNumbers: ['CH340C', 'STM32F103C8T6'],
      pinNames: ['PA10'],
    });
    assert.equal(fp1, fp2);

    const { entry } = addFeedbackEntry(
      {
        kind: 'false_positive',
        ruleId: 'ELEC-CROSS-VOLTAGE-DOMAIN',
        partNumbers: ['STM32F103C8T6'],
        actualIssue: rawText,
        expectedResult: 'Should allow FT pin',
      },
      fbHome,
    );
    assert.equal(entry.issueFingerprint?.startsWith('iss_'), true);
    const md = renderContributionMarkdown(buildContributionBundle({ feedbacks: [entry] }));
    assert.match(md, /公开可见/);
    assert.equal(md.includes('sk-1234567890abcdef'), false);
  } finally {
    rmSync(fbHome, { recursive: true, force: true });
  }

  // Honest coverage disclaimer when 0 FAIL findings exist but unknown rails exist
  const unknownRailSnap = makeSnapshot('unknown-rail-board', [
    {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'MYSTERY_IC_123',
      displayName: 'MYSTERY_IC_123',
      pins: [
        { number: '1', name: 'VDD', net: 'CUSTOM_RAIL_A' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'IO1', net: 'SIG1' },
        { number: '4', name: 'IO2', net: 'SIG2' },
      ],
    },
  ]);
  const audit = runDeterministicAuditWithCoverage(unknownRailSnap);
  const reportMd = renderScanMarkdown(
    {
      tool: 'OhmWatch',
      version: '0.7.0',
      mode: 'eprj3-readonly-stage',
      project: {
        name: 'unknown-rail-board',
        capturedAt: unknownRailSnap.capturedAt,
        netlistSource: 'jlceda_netlist_v2',
        formatValidationProblems: 0,
        componentCount: 1,
        netCount: 4,
        schDrcPassed: true,
        schDrcItemCount: 0,
        pcbDrcState: 'clean',
        pcbDrcCount: 0,
      },
      semanticModel: null,
      coverage: audit.coverage,
      summary: {
        total: audit.findings.length,
        deterministicCount: audit.findings.length,
        semanticCount: 0,
        critical: 0,
        high: 0,
        medium: 0,
        low: audit.findings.length,
        autoFixable: 0,
      },
      findings: audit.findings,
    },
    { verbose: true },
  );
  assert.match(reportMd, /在当前证据和已完成的检查范围内，未发现明确电气违规，仍存在未验证的项目。/);
  assert.match(reportMd, /详细规则执行矩阵/);
});
