// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { extractCapacitorRatedVoltage } from '../src/analyzer/netParsers.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { discoverBoardTargets, renderCorpusReportMarkdown } from '../src/bench/corpusCalibrator.ts';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { classifyComponentDatasheetCoverage } from '../src/datasheet/specs.ts';
import {
  addExemptPart,
  addFeedbackEntry,
  buildContributionBundle,
  getExemptPartSet,
  loadLearnedKnowledge,
  loadProjectPersistedPolicy,
  removeExemptPart,
  removeFeedbackEntry,
  renderContributionMarkdown,
  saveProjectPersistedPolicy,
  updateGlobalPreferences,
} from '../src/policy/learnedKnowledge.ts';
import { clonePresetPolicy } from '../src/policy/boardPolicy.ts';

function makeSnapshot(name: string, components: ProjectComponent[]): ProjectSnapshot {
  const netMap = new Map<
    string,
    Array<{ uniqueId: string; designator: string; pinNumber: string; pinName: string }>
  >();
  for (const c of components) {
    for (const p of c.pins) {
      if (!p.net) continue;
      const list = netMap.get(p.net) ?? [];
      list.push({
        uniqueId: c.uniqueId,
        designator: c.designator,
        pinNumber: p.number,
        pinName: p.name,
      });
      netMap.set(p.net, list);
    }
  }
  return {
    projectName: name,
    projectUuid: `uuid-${name}`,
    capturedAt: new Date().toISOString(),
    netlistSource: 'jlceda_netlist_v2',
    schDrcPassed: true,
    schDrcStrictPassed: true,
    pcbDrcState: 'passed',
    schDrcItems: [],
    pcbDrcItems: [],
    components,
    nets: Array.from(netMap.entries()).map(([netName, pins]) => ({ name: netName, pins })),
  };
}

function makeRes(id: string, value: string, net1: string, net2: string): ProjectComponent {
  return {
    uniqueId: `uid_${id}`,
    designator: id,
    displayName: value,
    partNumber: `RES-${value}`,
    value,
    footprint: 'R0603',
    pins: [
      { number: '1', name: '1', net: net1 },
      { number: '2', name: '2', net: net2 },
    ],
  };
}

function makeCap(id: string, value: string, ratedVoltage: string, net1: string, net2: string): ProjectComponent {
  return {
    uniqueId: `uid_${id}`,
    designator: id,
    displayName: `${value} ${ratedVoltage}`,
    partNumber: `CAP-${value}`,
    value,
    ratedVoltage,
    footprint: 'C0603',
    pins: [
      { number: '1', name: '1', net: net1 },
      { number: '2', name: '2', net: net2 },
    ],
  };
}

test('Rule 11 ELEC-BUCK-FB-VOUT-MISMATCH: catches swapped FB divider, passes valid divider and fixed-output part', () => {
  const makeBuck = (partNumber: string): ProjectComponent => ({
    uniqueId: 'uid_U1',
    designator: 'U1',
    displayName: partNumber,
    partNumber,
    footprint: 'SOT-23-5',
    pins: [
      { number: '1', name: 'EN', net: '+5V' },
      { number: '2', name: 'GND', net: 'GND' },
      { number: '3', name: 'LX', net: 'SW_NODE' },
      { number: '4', name: 'IN', net: '+5V' },
      { number: '5', name: 'FB', net: 'BUCK_FB' },
    ],
  });

  // TP: SY8089 (Vref=0.6V) targeting +3V3 with swapped R1=10k (top) / R2=45k (bottom) => Vcalc = 0.73V
  const tpSnap = makeSnapshot('buck-fb-swapped', [
    makeBuck('SY8089AAAC'),
    makeRes('R1', '10k', '+3V3', 'BUCK_FB'),
    makeRes('R2', '45k', 'BUCK_FB', 'GND'),
  ]);
  const tpFindings = runDeterministicAuditWithCoverage(tpSnap).findings.filter(
    (f) => f.ruleId === 'ELEC-BUCK-FB-VOUT-MISMATCH',
  );
  assert.equal(tpFindings.length, 1);
  assert.equal(tpFindings[0].severity, 'critical');
  assert.match(tpFindings[0].title, /接反/);

  // TN: SY8089 with correct R1=45k (top) / R2=10k (bottom) => Vcalc = 3.30V
  const tnValidSnap = makeSnapshot('buck-fb-valid', [
    makeBuck('SY8089AAAC'),
    makeRes('R1', '45k', '+3V3', 'BUCK_FB'),
    makeRes('R2', '10k', 'BUCK_FB', 'GND'),
  ]);
  const tnValidFindings = runDeterministicAuditWithCoverage(tnValidSnap).findings.filter(
    (f) => f.ruleId === 'ELEC-BUCK-FB-VOUT-MISMATCH',
  );
  assert.equal(tnValidFindings.length, 0);

  // TN: fixed-output variant suffix -3.3 skipped
  const tnFixedSnap = makeSnapshot('buck-fb-fixed', [
    makeBuck('SY8089-3.3'),
    makeRes('R1', '10k', '+3V3', 'BUCK_FB'),
    makeRes('R2', '45k', 'BUCK_FB', 'GND'),
  ]);
  const tnFixedFindings = runDeterministicAuditWithCoverage(tnFixedSnap).findings.filter(
    (f) => f.ruleId === 'ELEC-BUCK-FB-VOUT-MISMATCH',
  );
  assert.equal(tnFixedFindings.length, 0);
});

test('Rule 12 ELEC-UART-TX-RX-CONFLICT: catches TX<->TX & RX<->RX without connector, passes TX<->RX, connector-backed RX, and transceivers', () => {
  const makeMcu = (id: string, partNumber: string, txNet: string, rxNet: string): ProjectComponent => ({
    uniqueId: `uid_${id}`,
    designator: id,
    displayName: partNumber,
    partNumber,
    footprint: 'QFN-32',
    pins: [
      { number: '1', name: 'VDD', net: '+3V3' },
      { number: '2', name: 'GND', net: 'GND' },
      { number: '3', name: 'UART1_TX', net: txNet },
      { number: '4', name: 'UART1_RX', net: rxNet },
    ],
  });

  // TP1: TX<->TX conflict
  const txConflictSnap = makeSnapshot('uart-tx-tx', [
    makeMcu('U1', 'STM32F103C8T6', 'UART_BUS_A', 'NET_RX1'),
    makeMcu('U2', 'ESP32-S3', 'UART_BUS_A', 'NET_RX2'),
  ]);
  const txFindings = runDeterministicAuditWithCoverage(txConflictSnap).findings.filter(
    (f) => f.ruleId === 'ELEC-UART-TX-RX-CONFLICT',
  );
  assert.equal(txFindings.length, 1);
  assert.equal(txFindings[0].severity, 'high');

  // TP2: RX<->RX conflict without connector
  const rxConflictSnap = makeSnapshot('uart-rx-rx', [
    makeMcu('U1', 'STM32F103C8T6', 'NET_TX1', 'UART_BUS_B'),
    makeMcu('U2', 'ESP32-S3', 'NET_TX2', 'UART_BUS_B'),
  ]);
  const rxFindings = runDeterministicAuditWithCoverage(rxConflictSnap).findings.filter(
    (f) => f.ruleId === 'ELEC-UART-TX-RX-CONFLICT',
  );
  assert.equal(rxFindings.length, 1);

  // TN1: proper cross-over TX<->RX
  const okSnap = makeSnapshot('uart-ok', [
    makeMcu('U1', 'STM32F103C8T6', 'MCU_TO_ESP', 'ESP_TO_MCU'),
    makeMcu('U2', 'ESP32-S3', 'ESP_TO_MCU', 'MCU_TO_ESP'),
  ]);
  assert.equal(
    runDeterministicAuditWithCoverage(okSnap).findings.filter((f) => f.ruleId === 'ELEC-UART-TX-RX-CONFLICT').length,
    0,
  );

  // TN2: RX<->RX with external connector J1 present
  const connSnap = makeSnapshot('uart-rx-conn', [
    makeMcu('U1', 'STM32F103C8T6', 'NET_TX1', 'EXT_UART_RX'),
    makeMcu('U2', 'ESP32-S3', 'NET_TX2', 'EXT_UART_RX'),
    {
      uniqueId: 'uid_J1',
      designator: 'J1',
      displayName: 'Header-4P',
      partNumber: 'PH2.0-4P',
      footprint: 'HDR-4P',
      pins: [
        { number: '1', name: '1', net: 'EXT_UART_RX' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
  ]);
  assert.equal(
    runDeterministicAuditWithCoverage(connSnap).findings.filter((f) => f.ruleId === 'ELEC-UART-TX-RX-CONFLICT').length,
    0,
  );

  // TN3: RS232/RS485 transceiver excluded
  const transceiverSnap = makeSnapshot('uart-transceiver', [
    makeMcu('U1', 'STM32F103C8T6', 'TX_LINE', 'RX_LINE'),
    makeMcu('U2', 'MAX3232CSE', 'TX_LINE', 'RX_LINE'),
  ]);
  assert.equal(
    runDeterministicAuditWithCoverage(transceiverSnap).findings.filter(
      (f) => f.ruleId === 'ELEC-UART-TX-RX-CONFLICT',
    ).length,
    0,
  );
});

test('Rule 13 PROTO-USB-DP-DM-ERROR: catches D+/D- short, power/GND tie, and polarity swap; passes valid USB + ESD array', () => {
  const makeUsbMcu = (dpNet: string, dmNet: string): ProjectComponent => ({
    uniqueId: 'uid_U1',
    designator: 'U1',
    displayName: 'ESP32-S3',
    partNumber: 'ESP32-S3-WROOM-1',
    footprint: 'QFN-56',
    pins: [
      { number: '1', name: 'VDD', net: '+3V3' },
      { number: '2', name: 'GND', net: 'GND' },
      { number: '3', name: 'USB_DP', net: dpNet },
      { number: '4', name: 'USB_DM', net: dmNet },
    ],
  });

  const makeUsbConn = (dpNet: string, dmNet: string): ProjectComponent => ({
    uniqueId: 'uid_J1',
    designator: 'J1',
    displayName: 'TYPE-C-16P',
    partNumber: 'TYPE-C-31-M-12',
    footprint: 'USB-C-16P',
    pins: [
      { number: '1', name: 'VBUS', net: '+5V' },
      { number: '2', name: 'GND', net: 'GND' },
      { number: '3', name: 'D+', net: dpNet },
      { number: '4', name: 'D-', net: dmNet },
    ],
  });

  // TP1: D+ shorted to D-
  const shortSnap = makeSnapshot('usb-short', [makeUsbMcu('USB_SHORT', 'USB_SHORT')]);
  const shortFindings = runDeterministicAuditWithCoverage(shortSnap).findings.filter(
    (f) => f.ruleId === 'PROTO-USB-DP-DM-ERROR',
  );
  assert.ok(shortFindings.length >= 1);
  assert.equal(shortFindings[0].severity, 'critical');

  // TP2: D+ tied to GND
  const gndSnap = makeSnapshot('usb-gnd', [makeUsbMcu('GND', 'USB_DM')]);
  const gndFindings = runDeterministicAuditWithCoverage(gndSnap).findings.filter(
    (f) => f.ruleId === 'PROTO-USB-DP-DM-ERROR',
  );
  assert.equal(gndFindings.length, 1);
  assert.equal(gndFindings[0].severity, 'critical');

  // TP3: D+ / D- polarity swapped between MCU and connector
  const swapSnap = makeSnapshot('usb-swap', [
    makeUsbMcu('USB_A', 'USB_B'),
    makeUsbConn('USB_B', 'USB_A'),
  ]);
  const swapFindings = runDeterministicAuditWithCoverage(swapSnap).findings.filter(
    (f) => f.ruleId === 'PROTO-USB-DP-DM-ERROR',
  );
  assert.ok(swapFindings.length >= 1);
  assert.match(swapFindings[0].title, /极性反接/);

  // TN: proper D+ -> D+, D- -> D- with USBLC6 ESD array
  const okSnap = makeSnapshot('usb-ok', [
    makeUsbMcu('USB_DP', 'USB_DM'),
    makeUsbConn('USB_DP', 'USB_DM'),
    {
      uniqueId: 'uid_D1',
      designator: 'D1',
      displayName: 'USBLC6-2SC6',
      partNumber: 'USBLC6-2SC6',
      footprint: 'SOT-23-6',
      pins: [
        { number: '1', name: 'D+', net: 'USB_DM' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'D-', net: 'USB_DP' },
      ],
    },
  ]);
  assert.equal(
    runDeterministicAuditWithCoverage(okSnap).findings.filter((f) => f.ruleId === 'PROTO-USB-DP-DM-ERROR').length,
    0,
  );
});

test('Rule 14 ELEC-IC-DECOUPLING-MISSING: flags >=12-pin IC on rail with 0 GND caps and clears when 100nF cap exists', () => {
  const mcu: ProjectComponent = {
    uniqueId: 'uid_U1',
    designator: 'U1',
    displayName: 'STM32F103C8T6',
    partNumber: 'STM32F103C8T6',
    footprint: 'LQFP-48',
    pins: [
      { number: '1', name: 'VDD', net: '+3V3' },
      { number: '2', name: 'GND', net: 'GND' },
      ...Array.from({ length: 10 }, (_, i) => ({
        number: String(i + 3),
        name: `PA${i}`,
        net: `GPIO_${i}`,
      })),
    ],
  };

  const baseComponents: ProjectComponent[] = [
    mcu,
    makeCap('C1', '10uF', '25V', '+5V', 'GND'),
    makeRes('R1', '10k', '+3V3', 'GPIO_0'),
    makeRes('R2', '10k', '+3V3', 'GPIO_1'),
    makeRes('R3', '10k', '+3V3', 'GPIO_2'),
    makeRes('R4', '10k', '+3V3', 'GPIO_3'),
  ];

  // TP: +3V3 has 0 GND capacitors
  const tpSnap = makeSnapshot('decoupling-missing', baseComponents);
  const tpFindings = runDeterministicAuditWithCoverage(tpSnap).findings.filter(
    (f) => f.ruleId === 'ELEC-IC-DECOUPLING-MISSING',
  );
  assert.equal(tpFindings.length, 1);
  assert.equal(tpFindings[0].severity, 'medium');
  assert.deepEqual(tpFindings[0].nets, ['+3V3']);

  // TN: +3V3 has a 100nF decoupling cap to GND
  const tnSnap = makeSnapshot('decoupling-ok', [
    ...baseComponents,
    makeCap('C2', '100nF', '16V', '+3V3', 'GND'),
  ]);
  const tnFindings = runDeterministicAuditWithCoverage(tnSnap).findings.filter(
    (f) => f.ruleId === 'ELEC-IC-DECOUPLING-MISSING',
  );
  assert.equal(tnFindings.length, 0);
});

test('learnedKnowledge & coveragePolicy: exempt parts, global prefs, .epro2 policy persistence, and MLCC/passive calibration', () => {
  const tmpBase = mkdtempSync(join(tmpdir(), 'ohmwatch-learned-test-'));
  try {
    addExemptPart({ partNumber: 'CUSTOM-PART-999', category: 'connector', note: 'custom part' }, tmpBase);
    assert.ok(getExemptPartSet(tmpBase).has('CUSTOM-PART-999'));

    const unknownComp: ProjectComponent = {
      uniqueId: 'uid_Z9',
      designator: 'Z9',
      displayName: 'CUSTOM-PART-999',
      partNumber: 'CUSTOM-PART-999',
      footprint: 'CUSTOM-4P',
      pins: [
        { number: '1', name: 'P1', net: 'SIG1' },
        { number: '2', name: 'P2', net: 'SIG2' },
      ],
    };
    const cov = classifyComponentDatasheetCoverage({
      comp: unknownComp,
      exemptPartNumbers: getExemptPartSet(tmpBase),
      index: 0,
    });
    assert.equal(cov.requirement, 'OPTIONAL');
    assert.equal(cov.reasonCode, 'USER_LEARNED_NON_IC_EXEMPT');
    assert.equal(cov.blocking, false);

    removeExemptPart('custom-part-999', tmpBase);
    assert.equal(getExemptPartSet(tmpBase).has('CUSTOM-PART-999'), false);

    updateGlobalPreferences({ hideSmtExtendedByDefault: true, hideLowCoverageNotices: true }, tmpBase);
    const loaded = loadLearnedKnowledge(tmpBase);
    assert.equal(loaded.globalPreferences.hideSmtExtendedByDefault, true);
    assert.equal(loaded.globalPreferences.hideLowCoverageNotices, true);

    const fakeEpro2 = join(tmpBase, 'sample-board.epro2');
    const customPolicy = {
      ...clonePresetPolicy('mcu-mainboard'),
      waivers: [{ ruleId: 'DFM-JLCPCB-SMT-EXTENDED', target: 'R1', reason: 'accepted fee' }],
    };
    saveProjectPersistedPolicy(fakeEpro2, customPolicy, tmpBase);
    const restored = loadProjectPersistedPolicy(fakeEpro2, tmpBase);
    assert.ok(restored);
    assert.equal(restored.waivers?.length, 1);
    assert.equal(restored.waivers?.[0].ruleId, 'DFM-JLCPCB-SMT-EXTENDED');

    // Samsung CL & EIA MLCC rated voltage decoding
    assert.equal(
      extractCapacitorRatedVoltage({
        uniqueId: 'c1',
        designator: 'C1',
        displayName: '100nF',
        partNumber: 'CL05B104KO5NNNC',
        pins: [],
      }),
      16,
    );
    assert.equal(
      extractCapacitorRatedVoltage({
        uniqueId: 'c2',
        designator: 'C2',
        displayName: '18pF',
        partNumber: '0402CG180J500NT',
        pins: [],
      }),
      50,
    );

    // Feedback persistence & sanitized contribution bundle (must strip full paths)
    const { entry } = addFeedbackEntry(
      {
        kind: 'wrong_diagnosis',
        boardHint: 'C:\\Users\\SecretUser\\Projects\\my_secret_board.epro2',
        ruleId: 'ELEC-CROSS-VOLTAGE-DOMAIN',
        partNumbers: ['STM32F103C8T6', 'CH340C'],
        toolClaimed: '[critical] 跨电压域互联',
        actualIssue: '实际板子问题是 LDO 虚焊，IO 引脚支持 5V 容忍。',
        resolutionOrEvidence: '已补焊验证正常',
      },
      tmpBase,
    );
    assert.equal(entry.boardHint, 'my_secret_board.epro2');
    const afterFb = loadLearnedKnowledge(tmpBase);
    assert.equal(afterFb.feedbackEntries?.length, 1);

    const bundle = buildContributionBundle({
      profiles: [
        {
          profile: { profileId: 'CUSTOM-IC' },
          lcscId: 'C12345',
          documentName: 'C:\\temp\\secret\\datasheet.pdf',
        },
      ],
      exemptParts: afterFb.exemptParts,
      feedbacks: afterFb.feedbackEntries,
    });
    assert.equal(bundle.schemaVersion, 'ohmwatch-contribution-v1');
    assert.equal(bundle.profiles[0].documentName, 'datasheet.pdf');
    assert.equal(JSON.stringify(bundle).includes('SecretUser'), false);
    const md = renderContributionMarkdown(bundle);
    assert.match(md, /OhmWatch 社区脱敏贡献包/);
    assert.match(md, /ELEC-CROSS-VOLTAGE-DOMAIN/);

    const afterDelete = removeFeedbackEntry(entry.id, tmpBase);
    assert.equal(afterDelete.feedbackEntries?.length ?? 0, 0);

    // Passive CAP_0603 / 0.1u / RES_0603 / 0603WAF1002T5E must NEVER be misclassified as unclassified chips
    for (const passiveComp of [
      {
        uniqueId: 'p1',
        designator: 'C10',
        displayName: '0.1u',
        partNumber: 'CAP_0603',
        value: '0.1u',
        footprint: 'CAP_0603',
        pins: [
          { number: '1', name: '1', net: '+3V3' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      {
        uniqueId: 'p2',
        designator: 'R10',
        displayName: '10k',
        partNumber: '0603WAF1002T5E',
        footprint: 'RES_0603',
        pins: [
          { number: '1', name: '1', net: '+3V3' },
          { number: '2', name: '2', net: 'GPIO1' },
        ],
      },
    ]) {
      const pol = classifyComponentDatasheetCoverage({ comp: passiveComp, index: 0 });
      assert.notEqual(pol.reasonCode, 'ACTIVE_IC_REQUIRES_CONTROLLED_DATASHEET');
      assert.notEqual(pol.reasonCode, 'UNCLASSIFIED_COMPONENT_CONSERVATIVE_FAIL_CLOSED');
    }
  } finally {
    rmSync(tmpBase, { recursive: true, force: true });
  }
});

test('corpusCalibrator: discovers .epro2 and .eprj3 targets while skipping node_modules and renders markdown report', () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ohmwatch-corpus-test-'));
  try {
    writeFileSync(join(tmpDir, 'board-a.epro2'), 'stub', 'utf-8');
    mkdirSync(join(tmpDir, 'proj-b'), { recursive: true });
    writeFileSync(join(tmpDir, 'proj-b', 'proj-b.eprj3'), '{}', 'utf-8');
    mkdirSync(join(tmpDir, 'node_modules', 'ignored'), { recursive: true });
    writeFileSync(join(tmpDir, 'node_modules', 'ignored', 'skip.epro2'), 'stub', 'utf-8');

    const targets = discoverBoardTargets(tmpDir, 20);
    assert.equal(targets.length, 2);
    assert.deepEqual(
      targets.map((t) => `${t.name}:${t.kind}`).sort(),
      ['board-a:epro2', 'proj-b:eprj3'],
    );

    const md = renderCorpusReportMarkdown({
      dirPath: tmpDir,
      scannedAt: '2026-12-09T00:00:00.000Z',
      totalBoards: 2,
      passedScanCount: 2,
      zeroRiskBoards: 1,
      boards: [
        {
          name: 'board-a',
          path: join(tmpDir, 'board-a.epro2'),
          kind: 'epro2',
          ok: true,
          componentCount: 30,
          netCount: 20,
          riskCount: 0,
          lowCount: 1,
          gapCount: 0,
          durationMs: 1200,
          riskFindings: [],
          gaps: [],
        },
        {
          name: 'proj-b',
          path: join(tmpDir, 'proj-b'),
          kind: 'eprj3',
          ok: true,
          componentCount: 50,
          netCount: 40,
          riskCount: 1,
          lowCount: 0,
          gapCount: 1,
          durationMs: 1800,
          riskFindings: ['[high] ELEC-UART-TX-RX-CONFLICT: TX<->TX (U1,U2)'],
          gaps: ['U3:FOO[ACTIVE_IC_REQUIRES_CONTROLLED_DATASHEET]'],
        },
      ],
      topRiskRules: [
        {
          ruleId: 'ELEC-UART-TX-RX-CONFLICT',
          count: 1,
          boards: ['proj-b'],
          sampleTitle: 'TX<->TX',
        },
      ],
      topLowRules: [{ ruleId: 'DFM-JLCPCB-SMT-EXTENDED', count: 1, boards: ['board-a'] }],
      topUnknownPowerNets: [],
      topGapParts: [
        {
          partNumber: 'FOO',
          reasonCode: 'ACTIVE_IC_REQUIRES_CONTROLLED_DATASHEET',
          count: 1,
          boards: ['proj-b'],
        },
      ],
    });
    assert.match(md, /OhmWatch 批量样本校准报告/);
    assert.match(md, /board-a/);
    assert.match(md, /有风险告警的板子明细/);
    assert.match(md, /ELEC-UART-TX-RX-CONFLICT/);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
