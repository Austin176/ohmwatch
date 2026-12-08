// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import { executeScan } from '../src/application/scan.ts';
import { executePlanFix } from '../src/application/planFix.ts';
import { executeApplyFix } from '../src/application/applyFix.ts';
import {
  assertValidPlanIntegrity,
  computePlanHash,
  recordHumanApproval,
  WorkflowStore,
} from '../src/security/approval.ts';
import { detectDominantSmdPackage, resolvePassivePart } from '../src/fixer/passiveCatalog.ts';
import { formatOperationSummary, validateFixOperation } from '../src/fixer/operations.ts';
import {
  buildPassiveConnections,
  createSafeZoneCursor,
  planExposedPadGround,
  planPinPassivePlacement,
  type Rect,
} from '../src/fixer/schematicPlacement.ts';

function makeTempProject(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }), 'utf-8');
  return dir;
}

function makeRichFaultSnapshot(opts?: {
  dominantPkg?: '0402' | '0603' | '0805';
  ambiguousI2c?: boolean;
  includeUnknownEp?: boolean;
  repaired?: boolean;
}): ProjectSnapshot {
  const pkg = opts?.dominantPkg ?? '0402';
  const repaired = opts?.repaired ?? false;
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
        { number: '44', name: 'BOOT0', net: repaired ? 'FIX_U1_BOOT0' : '' },
        { number: '42', name: 'PB6', net: 'I2C1_SCL' },
        { number: '43', name: 'PB7', net: 'I2C1_SDA' },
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
        { number: '4', name: 'V3', net: repaired ? 'FIX_U2_V3' : '' },
      ],
    },
    {
      uniqueId: 'u_tp4056',
      designator: 'U3',
      partNumber: 'TP4056',
      displayName: 'TP4056',
      footprint: 'ESOP-8',
      pins: [
        { number: '4', name: 'VCC', net: '+5V' },
        { number: '3', name: 'GND', net: 'GND' },
        { number: '2', name: 'PROG', net: 'NET_PROG' },
        { number: '5', name: 'BAT', net: 'VBAT' },
        { number: '9', name: 'EP', net: repaired ? 'GND' : '' },
      ],
    },
    {
      uniqueId: 'j_usbc',
      designator: 'J1',
      partNumber: 'TYPE-C-16P',
      displayName: 'USB-C 16P Receptacle',
      footprint: 'USB-C-SMD',
      pins: [
        { number: 'A4', name: 'VBUS', net: '+5V' },
        { number: 'A1', name: 'GND', net: 'GND' },
        { number: 'A5', name: 'CC1', net: repaired ? 'FIX_J1_CC1' : '' },
        { number: 'B5', name: 'CC2', net: 'NET_CC2_OK' },
      ],
    },
    {
      uniqueId: 'r_cc2',
      designator: 'R1',
      partNumber: `${pkg}WAF5101T5E`,
      displayName: '5.1kΩ',
      footprint: `R${pkg}`,
      value: '5.1kΩ',
      pins: [
        { number: '1', name: '1', net: 'NET_CC2_OK' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
    {
      uniqueId: 'r_prog',
      designator: 'R2',
      partNumber: `${pkg}WAF1201T5E`,
      displayName: '1.2kΩ',
      footprint: `R${pkg}`,
      value: '1.2kΩ',
      pins: [
        { number: '1', name: '1', net: 'NET_PROG' },
        { number: '2', name: '2', net: 'GND' },
      ],
    },
  ];

  if (opts?.ambiguousI2c) {
    components.push({
      uniqueId: 'u_5v_i2c',
      designator: 'U9',
      partNumber: 'PCF8574',
      displayName: 'PCF8574',
      footprint: 'SOP-16',
      pins: [
        { number: '16', name: 'VDD', net: '+5V' },
        { number: '8', name: 'VSS', net: 'GND' },
        { number: '14', name: 'SCL', net: 'I2C1_SCL' },
        { number: '15', name: 'SDA', net: 'I2C1_SDA' },
      ],
    });
  }

  if (opts?.includeUnknownEp) {
    components.push({
      uniqueId: 'u_unk_ep',
      designator: 'U8',
      partNumber: 'CUSTOM-NEG-OPAMP-999',
      displayName: 'CUSTOM-NEG-OPAMP-999',
      footprint: 'QFN-16',
      pins: [
        { number: '1', name: 'VCC', net: '+5V' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '17', name: 'EP', net: '' },
      ],
    });
  }

  if (repaired) {
    components.push(
      {
        uniqueId: 'new_r3',
        designator: 'R3',
        partNumber: '0402WGF1002TCE',
        displayName: '10kΩ',
        footprint: 'R0402',
        value: '10kΩ',
        pins: [
          { number: '1', name: '1', net: 'FIX_U1_BOOT0' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      {
        uniqueId: 'new_c1',
        designator: 'C1',
        partNumber: 'CL05B104KO5NNNC',
        displayName: '100nF',
        footprint: 'C0402',
        value: '100nF',
        ratedVoltage: '16V',
        pins: [
          { number: '1', name: '1', net: 'FIX_U2_V3' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      {
        uniqueId: 'new_r4',
        designator: 'R4',
        partNumber: '0402WGF5101TCE',
        displayName: '5.1kΩ',
        footprint: 'R0402',
        value: '5.1kΩ',
        pins: [
          { number: '1', name: '1', net: 'FIX_J1_CC1' },
          { number: '2', name: '2', net: 'GND' },
        ],
      },
      {
        uniqueId: 'new_r5',
        designator: 'R5',
        partNumber: '0402WGF4701TCE',
        displayName: '4.7kΩ',
        footprint: 'R0402',
        value: '4.7kΩ',
        pins: [
          { number: '1', name: '1', net: '+3V3' },
          { number: '2', name: '2', net: 'I2C1_SCL' },
        ],
      },
      {
        uniqueId: 'new_r6',
        designator: 'R6',
        partNumber: '0402WGF4701TCE',
        displayName: '4.7kΩ',
        footprint: 'R0402',
        value: '4.7kΩ',
        pins: [
          { number: '1', name: '1', net: '+3V3' },
          { number: '2', name: '2', net: 'I2C1_SDA' },
        ],
      },
    );
  }

  // Build nets map from pins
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
    projectName: 'tier1-fixture',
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

test('T1-01: dominant SMD package auto-detection, tie-break, override, and verified LCSC catalog', () => {
  const snap0402 = makeRichFaultSnapshot({ dominantPkg: '0402' });
  const det = detectDominantSmdPackage(snap0402);
  assert.equal(det.package, '0402');
  assert.equal(det.source, 'detected');
  assert.equal(det.counts['0402'], 2);

  const override = detectDominantSmdPackage(snap0402, '0805');
  assert.equal(override.package, '0805');
  assert.equal(override.source, 'override');

  assert.equal(resolvePassivePart('res_10k', '0402').lcscId, 'C25744');
  assert.equal(resolvePassivePart('res_4k7', '0603').lcscId, 'C23162');
  assert.equal(resolvePassivePart('res_5k1', '0805').lcscId, 'C27834');
  assert.equal(resolvePassivePart('cap_100n', '0603').ratedVoltage, '50V');
});

test('T1-02: planFix generates all 4 Tier-1 ops safely, skips unknown EP & already-pulled CC2, refuses ambiguous I2C rail, supports --kinds & --exclude', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-t1-plan-'));
  try {
    const srcDir = makeTempProject(root, 'proj-t1');
    const store = new WorkflowStore(join(root, 'state'));

    const scan = await executeScan({
      projectPath: srcDir,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeRichFaultSnapshot({ dominantPkg: '0402', includeUnknownEp: true }),
    });

    const plan = await executePlanFix({ scanId: scan.scanId, store });
    assert.equal(plan.packageInfo?.package, '0402');
    // Expected: TP4056 EP (1) + BOOT0 (1) + CH340 V3 (1) + CC1 only (1, CC2 skipped!) + I2C SCL/SDA (2) = 6 ops
    // Unknown EP (U8) MUST NOT be auto-grounded!
    assert.equal(plan.operations.length, 6);
    assert.ok(plan.operations.some((op) => op.kind === 'ground_exposed_pad' && op.designator === 'U3'));
    assert.ok(!plan.operations.some((op) => op.kind === 'ground_exposed_pad' && op.designator === 'U8'));
    assert.ok(plan.operations.some((op) => op.kind === 'attach_pin_passive' && op.pinName === 'BOOT0' && op.part.lcscId === 'C25744'));
    assert.ok(plan.operations.some((op) => op.kind === 'attach_pin_passive' && op.pinName === 'V3' && op.part.lcscId === 'C1525'));
    assert.ok(plan.operations.some((op) => op.kind === 'attach_pin_passive' && op.pinName === 'CC1' && op.part.lcscId === 'C25905'));
    assert.ok(!plan.operations.some((op) => op.kind === 'attach_pin_passive' && op.pinName === 'CC2'));
    assert.equal(plan.operations.filter((op) => op.kind === 'add_i2c_pullup').length, 2);

    // Every operation summary must clearly print LCSC C-number for passive ops
    for (const op of plan.operations) {
      const s = formatOperationSummary(op);
      if (op.kind === 'attach_pin_passive' || op.kind === 'add_i2c_pullup') {
        assert.match(s, /C\d+/);
        assert.match(s, /耐压/);
      }
    }

    // --kinds filter & --exclude filter
    const filtered = await executePlanFix({
      scanId: scan.scanId,
      store,
      allowedKinds: ['ground_exposed_pad', 'attach_pin_passive'],
      excludeOperationIds: ['op_2'],
      preferredPackage: '0603',
    });
    assert.equal(filtered.packageInfo?.package, '0603');
    assert.ok(filtered.operations.every((op) => op.kind !== 'add_i2c_pullup'));
    assert.ok(!filtered.operations.some((op) => op.id === 'op_2'));
    assert.ok(filtered.operations.some((op) => op.kind === 'attach_pin_passive' && op.part.package === '0603'));

    // Ambiguous I2C voltage domain (3.3V + 5V on same I2C bus) -> NEVER guess pull-up rail!
    const ambScan = await executeScan({
      projectPath: srcDir,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeRichFaultSnapshot({ ambiguousI2c: true }),
    });
    const ambPlan = await executePlanFix({ scanId: ambScan.scanId, store });
    assert.equal(ambPlan.operations.filter((op) => op.kind === 'add_i2c_pullup').length, 0);
    assert.ok(ambPlan.manualSuggestions.some((m) => m.includes('PROTO-I2C-MISSING-PULLUP')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('T1-03: hybrid placement geometry enforces outward Ground(0)/Power(0)/NetLabel(0) and avoids dense pins', () => {
  // 1) Exposed pad bottom -> straight down + Ground(0)
  const epBottom = planExposedPadGround(
    { pinNumber: '9', pinName: 'EP', x: 300, y: 200, side: 'bottom' },
    [],
  );
  assert.equal(epBottom.flags[0].type, 'Ground');
  assert.equal(epBottom.flags[0].rotation, 0);
  assert.ok(epBottom.flags[0].y < 200);

  // 2) Clear horizontal pin -> direct local mode
  const cursor1 = createSafeZoneCursor([{ minX: 100, maxX: 400, minY: 100, maxY: 400 }]);
  const direct = planPinPassivePlacement({
    pin: { pinNumber: '4', pinName: 'V3', x: 400, y: 300, side: 'right' },
    fallbackNetName: 'OW_FIX_U2_V3',
    obstacles: [{ minX: 100, maxX: 390, minY: 200, maxY: 360 }],
    safeZoneCursor: cursor1,
  });
  assert.equal(direct.mode, 'direct');
  assert.equal(direct.pinStubWires.length, 0);

  // 3) Crowded MCU pin -> safe_zone fallback with outward horizontal stub + 0-deg NetLabel
  const denseObstacle: Rect = { minX: 410, maxX: 500, minY: 250, maxY: 350 };
  const safe = planPinPassivePlacement({
    pin: { pinNumber: '44', pinName: 'BOOT0', x: 400, y: 300, side: 'right' },
    fallbackNetName: 'OW_FIX_U1_BOOT0',
    obstacles: [denseObstacle],
    safeZoneCursor: cursor1,
  });
  assert.equal(safe.mode, 'safe_zone');
  assert.equal(safe.pinStubWires.length, 1);
  assert.equal(safe.pinStubLabels[0].rotation, 0);
  assert.equal(safe.pinStubLabels[0].net, 'OW_FIX_U1_BOOT0');

  // 4) Pull-up connections: Power(0) on topPin (+Y), horizontal NetLabel(0) on botPin (-Y)
  const pullup = buildPassiveConnections({
    pins: [
      { pinNumber: '1', pinName: '1', x: 600, y: 420, side: 'top' },
      { pinNumber: '2', pinName: '2', x: 600, y: 380, side: 'bottom' },
    ],
    connectionKind: 'pull_up',
    signalNet: 'I2C1_SCL',
    railNet: '+3V3',
  });
  assert.equal(pullup.flags[0].type, 'Power');
  assert.equal(pullup.flags[0].rotation, 0);
  assert.ok(pullup.flags[0].y > 420);
  assert.equal(pullup.labels[0].rotation, 0);
  assert.equal(pullup.labels[0].net, 'I2C1_SCL');
});

test('T1-04: validateFixOperation and assertValidPlanIntegrity reject malformed or tampered Tier-1 ops', () => {
  assert.throws(
    () => validateFixOperation({ id: 'op_1', kind: 'delete_pcb_trace', findingId: 'f1' }),
    /UNSUPPORTED_OPERATION/,
  );
  assert.throws(
    () =>
      validateFixOperation({
        id: 'op_1',
        kind: 'add_i2c_pullup',
        targetNet: 'I2C1_SCL',
        pullupRailNet: '+3V3',
        passiveRole: 'res_4k7',
        newDesignator: 'R99',
        findingId: 'f1',
        part: { ...resolvePassivePart('res_4k7', '0603'), lcscId: 'INVALID_ID' },
      }),
    /INVALID_OPERATION/,
  );

  // Tampered planHash fails closed
  const fakePlan = {
    schemaVersion: 1 as const,
    planId: 'plan_tamper',
    projectId: 'p1',
    projectPath: '/tmp/p1',
    sourceHash: 'abc',
    baselineScanId: 'scan_1',
    operations: [
      {
        id: 'op_1',
        kind: 'ground_exposed_pad' as const,
        componentId: 'u_tp4056',
        designator: 'U3',
        pinNumber: '9',
        pinName: 'EP',
        targetNet: 'GND' as const,
        findingId: 'f1',
      },
    ],
    manualSuggestions: [],
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    policyVersion: 'v0.7.0-tier1-schematic-safe',
    planHash: '0000000000000000',
  };
  assert.throws(() => assertValidPlanIntegrity(fakePlan), /PLAN_HASH_MISMATCH/);
  fakePlan.planHash = computePlanHash(fakePlan);
  assert.doesNotThrow(() => assertValidPlanIntegrity(fakePlan));
});

test('T1-05: apply + verify allowlisted topology diff passes on clean Tier-1 repair, sets pcbSyncRequired, and fails closed on collateral pin mutation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-t1-verify-'));
  try {
    const srcDir = makeTempProject(root, 'proj-t1-ver');
    const wsRoot = join(root, 'ws');
    const store = new WorkflowStore(join(wsRoot, 'state'));

    const scan = await executeScan({
      projectPath: srcDir,
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeRichFaultSnapshot({ dominantPkg: '0402', repaired: false }),
    });
    const plan = await executePlanFix({ scanId: scan.scanId, store });
    recordHumanApproval(store, {
      plan,
      actorId: 'tester',
      sessionId: 'tty-1',
      decision: 'APPROVED',
    });

    // 1) Clean repair -> PASS + pcbSyncRequired=true + exported artifact paths preserved
    const run = await executeApplyFix({
      planId: plan.planId,
      store,
      allowedRoots: [root],
      workspaceRootDir: wsRoot,
      exportEpro2: true,
      exportPng: true,
      executor: async ({ operations, exportOutputDir }) => ({
        appliedIds: operations.map((o) => o.id),
        exportedEpro2Path: exportOutputDir ? join(exportOutputDir, 'demo_fixed.epro2') : undefined,
        exportedPngPaths: exportOutputDir ? [join(exportOutputDir, 'demo_p1_fixed.png')] : [],
      }),
      snapshotProvider: async () => makeRichFaultSnapshot({ dominantPkg: '0402', repaired: true }),
    });

    assert.equal(run.state, 'SUCCEEDED', JSON.stringify(run.verifyResult));
    assert.equal(run.verifyResult?.status, 'PASS');
    assert.equal(run.verifyResult?.sourceUnchanged, true);
    assert.equal(run.verifyResult?.pcbSyncRequired, true);
    assert.match(run.verifyResult?.pcbSyncNote ?? '', /更新\/转换原理图到 PCB/);
    assert.ok(run.exportedEpro2Path?.endsWith('demo_fixed.epro2'));
    assert.equal(run.exportedPngPaths?.length, 1);

    // 2) Collateral unapproved pin mutation -> FAIL CLOSED
    const plan2 = await executePlanFix({ scanId: scan.scanId, store });
    recordHumanApproval(store, {
      plan: plan2,
      actorId: 'tester',
      sessionId: 'tty-2',
      decision: 'APPROVED',
    });
    const runBad = await executeApplyFix({
      planId: plan2.planId,
      store,
      allowedRoots: [root],
      workspaceRootDir: wsRoot,
      executor: async ({ operations }) => ({ appliedIds: operations.map((o) => o.id) }),
      snapshotProvider: async () => {
        const snap = makeRichFaultSnapshot({ dominantPkg: '0402', repaired: true });
        // Maliciously mutate an unapproved pin (U1.VDD -> +5V!)
        const u1 = snap.components.find((c) => c.uniqueId === 'u_stm32')!;
        u1.pins.find((p) => p.name === 'VDD')!.net = '+5V';
        return snap;
      },
    });
    assert.equal(runBad.state, 'FAILED');
    assert.ok(
      runBad.verifyResult?.regressions.some((r) => r.includes('UNAPPROVED_PIN_NET_CHANGE')),
      JSON.stringify(runBad.verifyResult?.regressions),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
