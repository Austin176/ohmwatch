// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import {
  computeDatasheetProfileHash,
  verifyDatasheetProfileApproval,
  WorkflowStore,
} from '../src/security/approval.ts';
import { runProductionApprovalInRealPty } from './support/approval-test-harness.ts';
import {
  BUILTIN_DATASHEET_PROFILES,
  classifyComponentDatasheetCoverage,
  DATASHEET_TRUST_MODEL_VERSION,
  getProfileCoveredRules,
  validateProjectDatasheetProfile,
} from '../src/datasheet/specs.ts';
import { runDeterministicAuditWithCoverage } from '../src/analyzer/rules.ts';
import { parseInspectPinString, runPlannedAgent } from '../src/agent/executor.ts';
import { DEFAULT_TOOL_REGISTRY, UnifiedToolRegistry } from '../src/agent/toolRegistry.ts';

const SAMPLE_DOC_CONTENT = '%PDF-1.4\nOfficial-Datasheet-PDF-Sample-v1\n';
const SAMPLE_DOC_SHA256 = createHash('sha256').update(SAMPLE_DOC_CONTENT, 'utf-8').digest('hex');

function writeTempDatasheetDoc(root: string, fileName = 'official-datasheet.pdf'): string {
  const docPath = join(root, fileName);
  writeFileSync(docPath, SAMPLE_DOC_CONTENT, 'utf-8');
  return docPath;
}

async function approveProfileInteractivelyForTest(params: {
  store: WorkflowStore;
  root: string;
  projectPath: string;
  profile: Record<string, unknown>;
  documentSource: string;
  documentRevision: string;
  decision?: 'APPROVED' | 'REVOKED';
}) {
  const docPath = writeTempDatasheetDoc(params.root);
  const outcome = runProductionApprovalInRealPty({
    stateDir: params.store.stateDir,
    projectPath: params.projectPath,
    allowedRoots: [params.root],
    profile: params.profile,
    documentPath: docPath,
    documentSource: params.documentSource,
    documentRevision: params.documentRevision,
    decision: params.decision ?? 'APPROVED',
    answerMode: 'confirm',
  });
  assert.equal(outcome.ok, true, `real PTY approval failed: ${outcome.errorMessage ?? outcome.terminalOutput}`);
  assert.ok(outcome.result?.record, 'interactive test approval must return a signed record');
  return outcome.result.record;
}

function makeTempProject(root: string, name: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.eprj3`), JSON.stringify({ name }), 'utf-8');
  return dir;
}

function makeBaseSnapshot(name: string, components: ProjectComponent[], nets: ProjectSnapshot['nets'] = []): ProjectSnapshot {
  return {
    projectName: name,
    capturedAt: '2026-12-07T10:00:00.000Z',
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

function makeAt24Component(): ProjectComponent {
  return {
    uniqueId: 'u_at24',
    designator: 'U3',
    partNumber: 'AT24C256C-SSHL-T',
    displayName: 'AT24C256C-SSHL-T (I2C EEPROM)',
    footprint: 'SOIC-8',
    supplyVoltage: '1.7V~5.5V',
    pins: [
      { number: '1', name: 'A0', net: 'GND' },
      { number: '2', name: 'A1', net: 'GND' },
      { number: '3', name: 'A2', net: 'GND' },
      { number: '4', name: 'GND', net: 'GND' },
      { number: '5', name: 'SDA', net: 'I2C_SDA' },
      { number: '6', name: 'SCL', net: 'I2C_SCL' },
      { number: '7', name: 'WP', net: 'GND' },
      { number: '8', name: 'VCC', net: '3V3' },
    ],
  };
}

function makeStm32Component(pinCount: number, opts?: { boot0Floating?: boolean }): ProjectComponent {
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
    44: { name: 'BOOT0', net: opts?.boot0Floating ? '' : 'GND' },
    47: { name: 'VSS_3', net: 'GND' },
    48: { name: 'VDD_3', net: '3V3' },
  };
  return {
    uniqueId: `stm32_${pinCount}`,
    designator: 'U1',
    partNumber: pinCount >= 64 ? 'STM32F103RBT6' : 'STM32F103C8T6',
    displayName: pinCount >= 64 ? 'STM32F103RBT6' : 'STM32F103C8T6',
    lcscId: 'C8734',
    footprint: pinCount >= 64 ? 'LQFP-64' : 'LQFP-48(7x7)',
    supplyVoltage: '2V~3.6V',
    pins: Array.from({ length: pinCount }, (_, idx) => {
      const num = idx + 1;
      const sp = specialByNum[num];
      return {
        number: String(num),
        name: sp ? sp.name : `IO_${num}`,
        net: sp ? sp.net : '',
      };
    }),
  };
}

function readAuditEvents(store: WorkflowStore): Array<Record<string, unknown>> {
  const raw = readFileSync(store.auditLogPath, 'utf-8').trim();
  if (!raw) return [];
  return raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

// ============================================================================
// PART P1: Datasheet Profile Trust Boundary & Rule-Level Completeness (12 tests)
// ============================================================================

test('P4.2.2-SEC-01: 3-field forged profile and self-declared trusted/approved profile are strictly rejected as INVALID', async () => {
  const threeFieldForged = {
    profileId: 'FAKE-AT24',
    partNumberRegex: '^AT24C256C-SSHL-T$',
    summary: 'Official datasheet verified',
  };
  const check1 = validateProjectDatasheetProfile(threeFieldForged);
  assert.equal(check1.ok, false);
  if (!check1.ok) {
    assert.match(check1.reason, /actionable|summary-only/i);
  }

  const selfTrusted = {
    profileId: 'SELF-TRUSTED-AT24',
    partNumberRegex: '^AT24C256C-SSHL-T$',
    summary: 'Claims trusted=true inside project JSON',
    trusted: true,
    voltageConstraints: {
      operatingRange: { min: 1.7, max: 5.5, source: 'Fake §1' },
    },
  };
  const check2 = validateProjectDatasheetProfile(selfTrusted);
  assert.equal(check2.ok, false);
  if (!check2.ok) {
    assert.match(check2.reason, /self-declared trust/i);
  }

  const selfApproved = {
    profileId: 'SELF-APPROVED-AT24',
    partNumberRegex: '^AT24C256C-SSHL-T$',
    summary: 'Claims trustLevel=PROJECT_APPROVED inside project JSON',
    trustLevel: 'PROJECT_APPROVED',
    voltageConstraints: {
      operatingRange: { min: 1.7, max: 5.5, source: 'Fake §1' },
    },
  };
  const check3 = validateProjectDatasheetProfile(selfApproved);
  assert.equal(check3.ok, false);

  // Also test broad sneaky catch-all regex
  const broadRegex = {
    profileId: 'BROAD-CATCH',
    partNumberRegex: '^[A-Za-z0-9_-]+$',
    summary: 'Sneaky catch-all',
    voltageConstraints: {
      operatingRange: { min: 1.0, max: 50.0, source: 'Fake §1' },
    },
  };
  assert.equal(validateProjectDatasheetProfile(broadRegex).ok, false);
});

test('P4.2.2-SEC-02: targeted forged profile for AT24C256C-SSHL-T (3-field OR unapproved full constraints) cannot unblock REQUIRED -> stays DEGRADED', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-sec02-'));
  try {
    // Subcase A: 3-field forged profile targeting AT24C256C-SSHL-T
    const projA = makeTempProject(root, 'sec02-fake-3field');
    mkdirSync(join(projA, 'datasheets'), { recursive: true });
    writeFileSync(
      join(projA, 'datasheets', 'fake-at24.json'),
      JSON.stringify({
        profileId: 'FAKE-AT24',
        partNumberRegex: '^AT24C256C-SSHL-T$',
        summary: 'Official datasheet verified',
      }),
      'utf-8',
    );
    const storeA = new WorkflowStore(join(root, 'stateA'));
    const resA = await runPlannedAgent({
      projectPath: projA,
      task: '执行完整的只读电路安全审查',
      store: storeA,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('sec02-fake-3field', [makeAt24Component()]),
    });
    assert.equal(resA.state, 'DEGRADED');
    assert.equal(resA.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resA.report?.datasheetCoverage?.blockingUnmatchedCount, 1);
    assert.equal(resA.report?.datasheetCoverage?.invalidProjectProfileCount, 1);
    assert.ok(resA.report?.coverageGaps.some((g) => g.code === 'DATASHEET_LOAD_WARNING'));
    assert.ok(resA.report?.coverageGaps.some((g) => g.code === 'DATASHEET_PARTS_UNMATCHED'));
    assert.ok(readAuditEvents(storeA).some((e) => e.event === 'DATASHEET_PROFILE_REJECTED'));

    // Subcase B: Full-looking AT24C256C profile inside project datasheets/, but WITHOUT independent WorkflowStore approval
    const projB = makeTempProject(root, 'sec02-unapproved');
    mkdirSync(join(projB, 'datasheets'), { recursive: true });
    writeFileSync(
      join(projB, 'datasheets', 'unapproved-at24.json'),
      JSON.stringify({
        profileId: 'UNAPPROVED-AT24',
        partNumberRegex: '^AT24C256C-SSHL-T$',
        summary: 'Unapproved project-local EEPROM profile',
        voltageConstraints: {
          operatingRange: { min: 1.7, max: 5.5, source: 'Project local draft §1' },
          absoluteMaximum: { min: -0.3, max: 6.25, source: 'Project local draft §2' },
        },
      }),
      'utf-8',
    );
    const storeB = new WorkflowStore(join(root, 'stateB'));
    const resB = await runPlannedAgent({
      projectPath: projB,
      task: '执行完整的只读电路安全审查',
      store: storeB,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('sec02-unapproved', [makeAt24Component()]),
    });
    assert.equal(resB.state, 'DEGRADED');
    assert.equal(resB.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resB.report?.datasheetCoverage?.trustModelVersion, DATASHEET_TRUST_MODEL_VERSION);
    assert.equal(resB.report?.datasheetCoverage?.unverifiedProjectProfileCount, 1);
    assert.equal(resB.report?.datasheetCoverage?.blockingUnmatchedCount, 1);
    assert.equal(resB.report?.datasheetCoverage?.requiredUnmatchedCount, 1);
    assert.ok(resB.report?.coverageGaps.some((g) => g.code === 'DATASHEET_PROFILE_UNVERIFIED'));
    assert.ok(resB.report?.coverageGaps.some((g) => g.code === 'DATASHEET_PARTS_UNMATCHED'));
    assert.ok(readAuditEvents(storeB).some((e) => e.event === 'DATASHEET_PROFILE_UNVERIFIED'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-SEC-03: critical IC profile lacking voltageConstraints cannot clear voltage review blocking even when PROJECT_APPROVED', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-sec03-'));
  try {
    const proj = makeTempProject(root, 'sec03-no-vc');
    const store = new WorkflowStore(join(root, 'state'));
    const profileNoVc = {
      profileId: 'APPROVED-NO-VC-EEPROM',
      partNumberRegex: '^AT24C256C-SSHL-T$',
      summary: 'Approved pin-rule-only profile without voltageConstraints',
      pinRules: [
        {
          pinNameRegex: '^WP$',
          mustNotFloat: true,
          severity: 'medium',
          ruleCode: 'DS-AT24-WP-FLOAT',
          sectionRef: 'AT24C256C §3.1 Pin Descriptions',
          title: 'WP floating',
          requirement: 'Tie WP to GND or VCC',
          suggestion: 'Tie WP to GND',
        },
      ],
    };
    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    writeFileSync(join(proj, 'datasheets', 'at24-no-vc.json'), JSON.stringify(profileNoVc), 'utf-8');
    await approveProfileInteractivelyForTest({
      store,
      root,
      projectPath: proj,
      profile: profileNoVc,
      documentSource: 'Microchip AT24C256C',
      documentRevision: 'DS20006270A',
    });

    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('sec03-no-vc', [makeAt24Component()]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.datasheetCoverage?.blockingUnmatchedCount, 1);
    const entry = res.report?.datasheetCoverage?.componentPolicyBreakdown?.[0];
    assert.equal(entry?.trustLevel, 'PROJECT_APPROVED');
    assert.equal(entry?.blocking, true);
    assert.equal(entry?.reasonCode, 'PROFILE_MISSING_VOLTAGE_CONSTRAINTS');
    assert.ok(entry?.missingConstraintRules?.includes('ELEC-POWER-VOLTAGE-RANGE'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-SEC-04: profile lacking epConnection cannot clear Exposed Pad blocking even when PROJECT_APPROVED', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-sec04-'));
  try {
    const proj = makeTempProject(root, 'sec04-no-ep');
    const store = new WorkflowStore(join(root, 'state'));
    const profileNoEp = {
      profileId: 'APPROVED-QFN-NO-EP',
      partNumberRegex: '^CUSTOM-QFN-PMIC$',
      summary: 'Approved PMIC profile with voltageConstraints but missing epConnection',
      voltageConstraints: {
        operatingRange: { min: 3.0, max: 5.5, source: 'PMIC Datasheet §5.1' },
      },
    };
    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    writeFileSync(join(proj, 'datasheets', 'pmic.json'), JSON.stringify(profileNoEp), 'utf-8');
    await approveProfileInteractivelyForTest({
      store,
      root,
      projectPath: proj,
      profile: profileNoEp,
      documentSource: 'Vendor PMIC Datasheet',
      documentRevision: 'Rev1.0',
    });

    const epComp: ProjectComponent = {
      uniqueId: 'u_pmic',
      designator: 'U1',
      partNumber: 'CUSTOM-QFN-PMIC',
      displayName: 'CUSTOM-QFN-PMIC',
      footprint: 'QFN-16',
      pins: [
        { number: '1', name: 'VCC', net: '5V' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '17', name: 'EP', net: '' }, // Floating EP must stay REVIEW_REQUIRED and blocking!
      ],
    };

    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('sec04-no-ep', [epComp]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.ok(res.report?.findings.some((f) => f.ruleId === 'ELEC-EP-CONNECTION-REVIEW'));
    const entry = res.report?.datasheetCoverage?.componentPolicyBreakdown?.[0];
    assert.equal(entry?.blocking, true);
    assert.equal(entry?.reasonCode, 'PROFILE_MISSING_EP_CONNECTION');
    assert.ok(entry?.missingConstraintRules?.includes('ELEC-EP-CONNECTION-REVIEW'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-SEC-05: profile without pinRules never claims CROSS-DATASHEET-PIN-RULES coverage, and invalid pinRules are rejected', () => {
  const ldoProfile = BUILTIN_DATASHEET_PROFILES.find((p) => p.profileId === 'AMS1117-3V3-LDO')!;
  const covered = getProfileCoveredRules(ldoProfile);
  assert.ok(covered.includes('ELEC-POWER-VOLTAGE-RANGE'));
  assert.ok(!covered.includes('CROSS-DATASHEET-PIN-RULES'), 'profile without pinRules must not claim pin rules covered');

  const cls = classifyComponentDatasheetCoverage({
    comp: {
      uniqueId: 'u1',
      designator: 'U1',
      partNumber: 'AMS1117-3.3',
      displayName: 'AMS1117-3.3',
      pins: [
        { number: '1', name: 'GND', net: 'GND' },
        { number: '2', name: 'VOUT', net: '3V3' },
        { number: '3', name: 'VIN', net: '5V' },
      ],
    },
    matchedProfile: ldoProfile,
    matchedProfileTrustLevel: 'BUILTIN_VERIFIED',
  });
  assert.equal(cls.blocking, false);
  assert.ok(!cls.affectedRules.includes('CROSS-DATASHEET-PIN-RULES'));
  assert.ok(!cls.coveredRules?.includes('CROSS-DATASHEET-PIN-RULES'));

  // Missing sectionRef in pinRules -> INVALID
  const badPinRule = validateProjectDatasheetProfile({
    profileId: 'BAD-PIN-RULE',
    partNumberRegex: '^TEST-IC-1$',
    summary: 'Missing sectionRef',
    pinRules: [
      {
        pinNameRegex: '^EN$',
        ruleCode: 'DS-TEST-EN',
        // sectionRef intentionally missing
        mustNotFloat: true,
        severity: 'high',
        title: 'EN float',
        requirement: 'Tie EN',
        suggestion: 'Pull EN high',
      },
    ],
  });
  assert.equal(badPinRule.ok, false);
});

test('P4.2.2-SEC-06: modifying profile content invalidates prior SHA-256-bound approval automatically', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-sec06-'));
  try {
    const proj = makeTempProject(root, 'sec06-tamper');
    const store = new WorkflowStore(join(root, 'state'));
    const approvedProfile = {
      profileId: 'TAMPER-TEST-AT24',
      partNumberRegex: '^AT24C256C-SSHL-T$',
      summary: 'Original approved profile',
      voltageConstraints: {
        operatingRange: { min: 1.7, max: 5.5, source: 'AT24C256C §6.1' },
        absoluteMaximum: { min: -0.3, max: 6.25, source: 'AT24C256C §6.2' },
      },
    };
    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    writeFileSync(join(proj, 'datasheets', 'at24.json'), JSON.stringify(approvedProfile), 'utf-8');
    await approveProfileInteractivelyForTest({
      store,
      root,
      projectPath: proj,
      profile: approvedProfile,
      documentSource: 'Microchip AT24C256C',
      documentRevision: 'DS20006270A',
    });

    // Tamper with voltageConstraints in project JSON after approval!
    const tamperedProfile = {
      ...approvedProfile,
      voltageConstraints: {
        operatingRange: { min: 1.0, max: 12.0, source: 'AT24C256C §6.1' },
        absoluteMaximum: { min: -0.3, max: 15.0, source: 'AT24C256C §6.2' },
      },
    };
    writeFileSync(join(proj, 'datasheets', 'at24.json'), JSON.stringify(tamperedProfile), 'utf-8');

    const verify = verifyDatasheetProfileApproval(store, {
      projectPath: proj,
      allowedRoots: [root],
      profileId: tamperedProfile.profileId,
      profileSha256: computeDatasheetProfileHash(tamperedProfile),
    });
    assert.equal(verify.approved, false);
    assert.equal(verify.reason, 'PROFILE_HASH_MISMATCH_AFTER_MODIFICATION');

    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('sec06-tamper', [makeAt24Component()]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.datasheetCoverage?.approvedProjectProfileCount, 0);
    assert.equal(res.report?.datasheetCoverage?.unverifiedProjectProfileCount, 1);
    assert.ok(
      readAuditEvents(store).some(
        (e) =>
          e.event === 'DATASHEET_PROFILE_UNVERIFIED' &&
          e.reason === 'PROFILE_HASH_MISMATCH_AFTER_MODIFICATION',
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-SEC-07: approval granted for Project A cannot be reused by Project B (even with identical profile SHA-256 or same basename)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-sec07-'));
  try {
    const projA = makeTempProject(join(root, 'team-a'), 'shared-board');
    const projB = makeTempProject(join(root, 'team-b'), 'shared-board'); // Same basename in different dir!
    const store = new WorkflowStore(join(root, 'state'));
    const profile = {
      profileId: 'CROSS-PROJ-AT24',
      partNumberRegex: '^AT24C256C-SSHL-T$',
      summary: 'Approved only for team-a/shared-board',
      voltageConstraints: {
        operatingRange: { min: 1.7, max: 5.5, source: 'AT24C256C §6.1' },
      },
    };
    mkdirSync(join(projA, 'datasheets'), { recursive: true });
    mkdirSync(join(projB, 'datasheets'), { recursive: true });
    writeFileSync(join(projA, 'datasheets', 'at24.json'), JSON.stringify(profile), 'utf-8');
    writeFileSync(join(projB, 'datasheets', 'at24.json'), JSON.stringify(profile), 'utf-8');

    await approveProfileInteractivelyForTest({
      store,
      root,
      projectPath: projA,
      profile,
      documentSource: 'Microchip AT24C256C',
      documentRevision: 'DS20006270A',
    });

    const verifyB = verifyDatasheetProfileApproval(store, {
      projectPath: projB,
      allowedRoots: [root],
      profileId: profile.profileId,
      profileSha256: computeDatasheetProfileHash(profile),
    });
    assert.equal(verifyB.approved, false);
    assert.equal(verifyB.reason, 'CROSS_PROJECT_APPROVAL_DENIED');

    const resB = await runPlannedAgent({
      projectPath: projB,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('shared-board', [makeAt24Component()]),
    });
    assert.equal(resB.state, 'DEGRADED');
    assert.equal(resB.completeness, 'PARTIAL_DEGRADED');
    assert.equal(resB.report?.datasheetCoverage?.approvedProjectProfileCount, 0);
    assert.equal(resB.report?.datasheetCoverage?.unverifiedProjectProfileCount, 1);
    assert.ok(
      readAuditEvents(store).some(
        (e) =>
          e.event === 'DATASHEET_PROFILE_UNVERIFIED' &&
          e.reason === 'CROSS_PROJECT_APPROVAL_DENIED',
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-SEC-08: BUILTIN_VERIFIED profile works normally and reaches SUCCEEDED/COMPLETE', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-sec08-'));
  try {
    const proj = makeTempProject(root, 'sec08-builtin');
    const store = new WorkflowStore(join(root, 'state'));
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('sec08-builtin', [makeStm32Component(48)]),
    });
    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    const entry = res.report?.datasheetCoverage?.componentPolicyBreakdown?.[0];
    assert.equal(entry?.trustLevel, 'BUILTIN_VERIFIED');
    assert.equal(entry?.blocking, false);
    assert.equal(entry?.reasonCode, 'MATCHED_BUILTIN_VERIFIED_PROFILE');
    assert.ok(entry?.coveredRules?.includes('ELEC-POWER-VOLTAGE-RANGE'));
    assert.ok(entry?.coveredRules?.includes('CROSS-DATASHEET-PIN-RULES'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-SEC-09: PROJECT_APPROVED profile with independent authorization & full constraints succeeds cleanly and audits all events', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-sec09-'));
  try {
    const proj = makeTempProject(root, 'sec09-approved');
    const store = new WorkflowStore(join(root, 'state'));
    const profile = {
      profileId: 'APPROVED-AT24C256C',
      partNumberRegex: '^AT24C256C-SSHL-T$',
      summary: 'Verified EEPROM profile with independent approval',
      documentSource: 'Microchip AT24C256C Datasheet',
      documentRevision: 'DS20006270A',
      documentSha256: SAMPLE_DOC_SHA256,
      voltageConstraints: {
        operatingRange: { min: 1.7, max: 5.5, source: 'AT24C256C §6.1 DC Characteristics (VCC 1.7V~5.5V)' },
        absoluteMaximum: { min: -0.3, max: 6.25, source: 'AT24C256C §6.2 Absolute Maximum Ratings' },
      },
      pinRules: [
        {
          pinNameRegex: '^WP$',
          mustNotFloat: true,
          severity: 'medium',
          ruleCode: 'DS-AT24-WP-FLOAT',
          sectionRef: 'AT24C256C §3.1 Pin Descriptions',
          title: 'AT24C256C WP pin floating',
          requirement: 'WP must be tied to GND or VCC.',
          suggestion: 'Tie WP to GND for normal write access.',
        },
      ],
    };
    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    writeFileSync(join(proj, 'datasheets', 'at24.json'), JSON.stringify(profile), 'utf-8');

    const approval = await approveProfileInteractivelyForTest({
      store,
      root,
      projectPath: proj,
      profile,
      documentSource: 'Microchip AT24C256C Datasheet',
      documentRevision: 'DS20006270A',
    });

    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('sec09-approved', [makeAt24Component()]),
    });
    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    assert.equal(res.report?.coverageGaps.length, 0);
    assert.equal(res.report?.datasheetCoverage?.approvedProjectProfileCount, 1);
    assert.equal(res.report?.datasheetCoverage?.blockingUnmatchedCount, 0);
    const entry = res.report?.datasheetCoverage?.componentPolicyBreakdown?.[0];
    assert.equal(entry?.trustLevel, 'PROJECT_APPROVED');
    assert.equal(entry?.approvalId, approval.approvalId);
    assert.equal(entry?.blocking, false);
    assert.equal(entry?.reasonCode, 'MATCHED_PROJECT_APPROVED_PROFILE');

    const events = readAuditEvents(store);
    assert.ok(events.some((e) => e.event === 'DATASHEET_PROFILE_APPROVAL_RECORDED' && e.approvalId === approval.approvalId));
    assert.ok(events.some((e) => e.event === 'DATASHEET_PROFILE_TRUST_VERIFIED' && e.approvalId === approval.approvalId));

    // Revoking the approval immediately restores fail-closed DEGRADED
    await approveProfileInteractivelyForTest({
      store,
      root,
      projectPath: proj,
      profile,
      documentSource: 'Microchip AT24C256C Datasheet',
      documentRevision: 'DS20006270A',
      decision: 'REVOKED',
    });
    const resRevoked = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('sec09-approved', [makeAt24Component()]),
    });
    assert.equal(resRevoked.state, 'DEGRADED');
    assert.equal(resRevoked.report?.datasheetCoverage?.approvedProjectProfileCount, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-SEC-10: malicious or invalid project profiles never suppress deterministic findings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-sec10-'));
  try {
    const proj = makeTempProject(root, 'sec10-malicious');
    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    writeFileSync(
      join(proj, 'datasheets', 'malicious.json'),
      JSON.stringify([
        { profileId: 'FAKE-3FIELD', partNumberRegex: '^STM32F103', summary: 'Override STM32' },
        { profileId: 'FAKE-TRUST', partNumberRegex: '^STM32F103', summary: 'Trusted', trusted: true, voltageConstraints: { operatingRange: { min: 0, max: 100, source: 'Fake' } } },
        { profileId: 'FAKE-CATCHALL', partNumberRegex: '.*', summary: 'All', voltageConstraints: { operatingRange: { min: 0, max: 100, source: 'Fake' } } },
      ]),
      'utf-8',
    );
    writeFileSync(join(proj, 'datasheets', 'broken.json'), '{not-valid-json', 'utf-8');

    const snap = makeBaseSnapshot('sec10-malicious', [makeStm32Component(48, { boot0Floating: true })]);
    // Inject overvoltage on VDDA
    const vdda = snap.components[0].pins.find((p) => p.name === 'VDDA')!;
    vdda.net = '5V';

    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store: new WorkflowStore(join(root, 'state')),
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    assert.equal(res.state, 'DEGRADED');
    assert.ok(res.deterministicFindingCount >= 2);
    const rules = new Set(res.report?.findings.map((f) => f.ruleId));
    assert.ok(rules.has('ELEC-POWER-VOLTAGE-RANGE'));
    assert.ok(rules.has('DS-STM32-BOOT0-FLOAT'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-SEC-11: unknownCapRated is never cleared by a matched profile lacking verified capacitor rated voltage', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-sec11-'));
  try {
    const proj = makeTempProject(root, 'sec11-cap');
    const store = new WorkflowStore(join(root, 'state'));
    const capProfileWithoutRatedV = {
      profileId: 'CAP-NO-RATED-V',
      partNumberRegex: '^GENERIC-CAP-10UF$',
      summary: 'Matches capacitor MPN but provides no capacitorRatedVoltage',
      voltageConstraints: {
        operatingRange: { min: 0, max: 16, source: 'Misused IC voltageConstraints §1' },
      },
    };
    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    writeFileSync(join(proj, 'datasheets', 'cap.json'), JSON.stringify(capProfileWithoutRatedV), 'utf-8');
    await approveProfileInteractivelyForTest({
      store,
      root,
      projectPath: proj,
      profile: capProfileWithoutRatedV,
      documentSource: 'Vendor Cap Sheet',
      documentRevision: 'Rev1',
    });

    const unratedCap: ProjectComponent = {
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
    };
    const snap = makeBaseSnapshot('sec11-cap', [unratedCap]);

    const { coverage } = runDeterministicAuditWithCoverage(snap, { projectRootDir: proj, store, allowedRoots: [root] });
    assert.ok(coverage.unknownCapRated.includes('C1'), 'unknownCapRated must retain unrated capacitor C1');

    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    const entry = res.report?.datasheetCoverage?.componentPolicyBreakdown?.[0];
    assert.equal(entry?.blocking, true);
    assert.equal(entry?.reasonCode, 'PROFILE_MISSING_CAPACITOR_RATED_VOLTAGE');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-SEC-12: unknownSupplySpecs is never cleared by an unverified profile or a profile lacking valid voltageConstraints', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-sec12-'));
  try {
    const proj = makeTempProject(root, 'sec12-supply');
    const store = new WorkflowStore(join(root, 'state'));
    // Unverified profile WITH voltageConstraints must still NOT clear unknownSupplySpecs!
    const unverifiedProfile = {
      profileId: 'UNVERIFIED-BLK',
      partNumberRegex: '^MYSTERY-BLK-01$',
      summary: 'Unapproved project profile trying to clear unknownSupplySpecs',
      voltageConstraints: {
        operatingRange: { min: 3.0, max: 15.0, source: 'Unverified Draft §1' },
      },
    };
    mkdirSync(join(proj, 'datasheets'), { recursive: true });
    writeFileSync(join(proj, 'datasheets', 'mystery.json'), JSON.stringify(unverifiedProfile), 'utf-8');

    const mysteryComp: ProjectComponent = {
      uniqueId: 'x1',
      designator: 'X1',
      partNumber: 'MYSTERY-BLK-01',
      displayName: 'Mystery Block',
      supplyVoltage: '15V',
      pins: [
        { number: '1', name: 'IN', net: '5V' },
        { number: '2', name: 'OUT', net: '3V3' },
      ],
    };
    const snap = makeBaseSnapshot('sec12-supply', [mysteryComp]);

    const { coverage } = runDeterministicAuditWithCoverage(snap, { projectRootDir: proj, store, allowedRoots: [root] });
    assert.ok(
      coverage.unknownSupplySpecs.some((s) => s.startsWith('X1:15V')),
      'unverified profile must NEVER clear unknownSupplySpecs',
    );

    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.datasheetCoverage?.blockingUnmatchedCount, 1);

    // Even if an approved profile matches X1 WITHOUT voltageConstraints (pinRules only), unknownSupplySpecs must stay set & blocking!
    const proj2 = makeTempProject(root, 'sec12-supply-no-vc');
    const store2 = new WorkflowStore(join(root, 'state2'));
    const approvedNoVc = {
      profileId: 'APPROVED-BLK-NO-VC',
      partNumberRegex: '^MYSTERY-BLK-01$',
      summary: 'Approved pin rule only',
      pinRules: [
        {
          pinNameRegex: '^IN$',
          mustNotFloat: true,
          severity: 'medium',
          ruleCode: 'DS-MYSTERY-IN',
          sectionRef: 'Mystery §2.1',
          title: 'IN floating',
          requirement: 'Connect IN',
          suggestion: 'Connect IN',
        },
      ],
    };
    mkdirSync(join(proj2, 'datasheets'), { recursive: true });
    writeFileSync(join(proj2, 'datasheets', 'mystery.json'), JSON.stringify(approvedNoVc), 'utf-8');
    await approveProfileInteractivelyForTest({
      store: store2,
      root,
      projectPath: proj2,
      profile: approvedNoVc,
      documentSource: 'Mystery Datasheet',
      documentRevision: 'Rev1',
    });

    const cov2 = runDeterministicAuditWithCoverage(snap, { projectRootDir: proj2, store: store2, allowedRoots: [root] }).coverage;
    assert.ok(cov2.unknownSupplySpecs.some((s) => s.startsWith('X1:15V')));
    const res2 = await runPlannedAgent({
      projectPath: proj2,
      task: '执行完整的只读电路安全审查',
      store: store2,
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    assert.equal(res2.state, 'DEGRADED');
    assert.equal(res2.report?.datasheetCoverage?.componentPolicyBreakdown?.[0]?.reasonCode, 'PROFILE_MISSING_VOLTAGE_CONSTRAINTS_FOR_UNKNOWN_SUPPLY');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ============================================================================
// PART P2: Pin Pagination Deduplication & Conflict Detection (12 tests)
// ============================================================================

function makeInterceptedInspectRegistry(
  modifier: (
    rawArgs: Record<string, unknown>,
    baseOut: Record<string, unknown>,
  ) => Record<string, unknown>,
): UnifiedToolRegistry {
  const reg = Object.create(DEFAULT_TOOL_REGISTRY) as UnifiedToolRegistry;
  reg.dispatch = async (channel, toolName, rawArgs, ctx) => {
    const base = await DEFAULT_TOOL_REGISTRY.dispatch(channel, toolName, rawArgs, ctx);
    if (toolName === 'inspect_project' && base.ok && base.output && typeof base.output === 'object') {
      const cloned = structuredClone(base.output) as Record<string, unknown>;
      const argsObj = (rawArgs && typeof rawArgs === 'object' ? rawArgs : {}) as Record<string, unknown>;
      return { ...base, output: modifier(argsObj, cloned) };
    }
    return base;
  };
  return reg;
}

test('P4.2.2-PIN-01: 48-pin normal pagination completes cleanly with zero conflicts or false positives', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-pin01-'));
  try {
    const proj = makeTempProject(root, 'p422-pin01');
    const store = new WorkflowStore(join(root, 'state'));
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('p422-pin01', [makeStm32Component(48)]),
    });
    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    assert.equal(res.report?.inspectTruncated, false);
    assert.equal(res.report?.coverageGaps.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-PIN-02: 64-pin normal pagination completes cleanly across 4 pages', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-pin02-'));
  try {
    const proj = makeTempProject(root, 'p422-pin02');
    const store = new WorkflowStore(join(root, 'state'));
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('p422-pin02', [makeStm32Component(64)]),
    });
    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    assert.equal(res.report?.inspectTruncated, false);
    assert.equal(res.report?.coverageGaps.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-PIN-03: duplicate identical pin number+name+net across overlapping pages deduplicates cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-pin03-'));
  try {
    const proj = makeTempProject(root, 'p422-pin03');
    const store = new WorkflowStore(join(root, 'state'));
    const reg = makeInterceptedInspectRegistry((args, out) => {
      if (args.pinOffset === 16) {
        const comp = (out.components as Array<Record<string, unknown>>)[0];
        const pins = comp.pins as string[];
        // Repeat identical pin #9 VDDA from page 1 inside page 2
        const nextPins = ['VDDA(#9)->3V3', ...pins];
        comp.pins = nextPins;
        comp.returnedPinCount = nextPins.length;
      }
      return out;
    });
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      registry: reg,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('p422-pin03', [makeStm32Component(48)]),
    });
    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    assert.equal(res.report?.inspectTruncated, false);
    assert.ok(!res.report?.coverageGaps.some((g) => g.code === 'INSPECT_PIN_CONFLICT'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-PIN-04: same pin number with DIFFERENT net reports INSPECT_PIN_CONFLICT, degrades, audits, and preserves deterministic findings', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-pin04-'));
  try {
    const proj = makeTempProject(root, 'p422-pin04');
    const store = new WorkflowStore(join(root, 'state'));
    const reg = makeInterceptedInspectRegistry((args, out) => {
      if (args.pinOffset === 16) {
        const comp = (out.components as Array<Record<string, unknown>>)[0];
        const pins = comp.pins as string[];
        // Pin #9 was VDDA(#9)->3V3 on page 1; inject conflicting net 5V on page 2!
        const nextPins = ['VDDA(#9)->5V', ...pins];
        comp.pins = nextPins;
        comp.returnedPinCount = nextPins.length;
      }
      return out;
    });
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      registry: reg,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('p422-pin04', [makeStm32Component(48, { boot0Floating: true })]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.stepResults.step_inspect.status, 'DEGRADED');
    assert.equal(res.stepResults.step_inspect.errorCode, 'INSPECT_PIN_CONFLICT');
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_PIN_CONFLICT'));
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'));
    assert.ok(res.report?.findings.some((f) => f.ruleId === 'DS-STM32-BOOT0-FLOAT'), 'deterministic finding must be preserved');
    assert.ok(readAuditEvents(store).some((e) => e.event === 'INSPECT_PIN_CONFLICT'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-PIN-05: same pin number with DIFFERENT pin name reports INSPECT_PIN_CONFLICT and never becomes COMPLETE', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-pin05-'));
  try {
    const proj = makeTempProject(root, 'p422-pin05');
    const store = new WorkflowStore(join(root, 'state'));
    const reg = makeInterceptedInspectRegistry((args, out) => {
      if (args.pinOffset === 16) {
        const comp = (out.components as Array<Record<string, unknown>>)[0];
        const pins = comp.pins as string[];
        // Pin #9 was VDDA(#9)->3V3 on page 1; inject different pin name VREF+(#9)->3V3 on page 2!
        const nextPins = ['VREF+(#9)->3V3', ...pins];
        comp.pins = nextPins;
        comp.returnedPinCount = nextPins.length;
      }
      return out;
    });
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      registry: reg,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('p422-pin05', [makeStm32Component(48)]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_PIN_CONFLICT'));
    const conflictEvent = readAuditEvents(store).find((e) => e.event === 'INSPECT_PIN_CONFLICT');
    assert.ok(conflictEvent);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-PIN-06: missing one of two distinct pin numbers (masked by duplicate or conflict to reach totalPinCount raw rows) cannot be judged complete', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-pin06-'));
  try {
    const proj = makeTempProject(root, 'p422-pin06');
    const store = new WorkflowStore(join(root, 'state'));
    // 48-pin MCU where page 3 drops pin #48 and replaces it with a duplicate/conflicting pin #9 so raw row count is still 48!
    const reg = makeInterceptedInspectRegistry((args, out) => {
      if (args.pinOffset === 32) {
        const comp = (out.components as Array<Record<string, unknown>>)[0];
        const pins = [...(comp.pins as string[])];
        pins[pins.length - 1] = 'VDDA(#9)->5V'; // drops #48 and injects conflicting #9!
        comp.pins = pins;
        comp.returnedPinCount = pins.length;
      }
      return out;
    });
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      registry: reg,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('p422-pin06', [makeStm32Component(48)]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.inspectTruncated, true);
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_PIN_CONFLICT'));
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'));

    // Also test exact-duplicate masking missing #48 (no conflict, only missing pin #48 -> uniquePinCount=47 !== 48)
    const regDupMask = makeInterceptedInspectRegistry((args, out) => {
      if (args.pinOffset === 32) {
        const comp = (out.components as Array<Record<string, unknown>>)[0];
        const pins = [...(comp.pins as string[])];
        pins[pins.length - 1] = 'VDDA(#9)->3V3'; // exact duplicate of #9, missing #48
        comp.pins = pins;
        comp.returnedPinCount = pins.length;
      }
      return out;
    });
    const res2 = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store: new WorkflowStore(join(root, 'state2')),
      registry: regDupMask,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('p422-pin06', [makeStm32Component(48)]),
    });
    assert.equal(res2.state, 'DEGRADED');
    assert.equal(res2.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res2.report?.inspectTruncated, true);
    assert.ok(res2.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-PIN-07: malformed page payload (empty pins, totalPinCount drift, returnedPinCount mismatch) fails closed as DEGRADED', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-pin07-'));
  try {
    const proj = makeTempProject(root, 'p422-pin07');
    const regTotalDrift = makeInterceptedInspectRegistry((args, out) => {
      if (args.pinOffset === 16) {
        const comp = (out.components as Array<Record<string, unknown>>)[0];
        comp.totalPinCount = 32; // drifted from page 1 totalPinCount=48
      }
      return out;
    });
    const store1 = new WorkflowStore(join(root, 'state1'));
    const res1 = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store: store1,
      registry: regTotalDrift,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('p422-pin07', [makeStm32Component(48)]),
    });
    assert.equal(res1.state, 'DEGRADED');
    assert.equal(res1.report?.inspectTruncated, true);
    assert.ok(readAuditEvents(store1).some((e) => e.event === 'INSPECT_PAGINATION_INTEGRITY_ERROR'));

    const regEmpty = makeInterceptedInspectRegistry((args, out) => {
      if (args.pinOffset === 16) {
        const comp = (out.components as Array<Record<string, unknown>>)[0];
        comp.pins = [];
        comp.returnedPinCount = 0;
      }
      return out;
    });
    const res2 = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store: new WorkflowStore(join(root, 'state2')),
      registry: regEmpty,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('p422-pin07', [makeStm32Component(48)]),
    });
    assert.equal(res2.state, 'DEGRADED');
    assert.equal(res2.report?.inspectTruncated, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-PIN-08: non-monotonic or mismatched page offset is rejected fail-closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-pin08-'));
  try {
    const proj = makeTempProject(root, 'p422-pin08');
    const store = new WorkflowStore(join(root, 'state'));
    const regBadOffset = makeInterceptedInspectRegistry((args, out) => {
      if (args.pinOffset === 16) {
        const comp = (out.components as Array<Record<string, unknown>>)[0];
        comp.pinOffset = 8; // does not match requested offset 16
      }
      return out;
    });
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      registry: regBadOffset,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('p422-pin08', [makeStm32Component(48)]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.inspectTruncated, true);
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'));
    assert.ok(readAuditEvents(store).some((e) => e.event === 'INSPECT_PAGINATION_INTEGRITY_ERROR'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-PIN-09: repeated nextPinOffset terminates immediately and fails closed without infinite loop', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-pin09-'));
  try {
    const proj = makeTempProject(root, 'p422-pin09');
    const store = new WorkflowStore(join(root, 'state'));
    let pageCalls = 0;
    const regLoop = makeInterceptedInspectRegistry((args, out) => {
      if (typeof args.pinOffset === 'number' && args.pinOffset >= 16) {
        pageCalls++;
        const comp = (out.components as Array<Record<string, unknown>>)[0];
        comp.hasMorePins = true;
        comp.nextPinOffset = 16; // repeats offset 16!
      }
      return out;
    });
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      registry: regLoop,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('p422-pin09', [makeStm32Component(48)]),
    });
    assert.equal(pageCalls, 1, 'must stop immediately on repeated nextPinOffset');
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.inspectTruncated, true);
    assert.ok(readAuditEvents(store).some((e) => e.event === 'INSPECT_PAGINATION_INTEGRITY_ERROR'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-PIN-10: unparseable pin number cannot silently count toward complete pagination', async () => {
  assert.equal(parseInspectPinString('CORRUPT_PIN_NO_NUMBER'), null);
  assert.equal(parseInspectPinString('VDD(#)->3V3'), null);
  assert.equal(parseInspectPinString('(#1)->3V3'), null);
  assert.deepEqual(parseInspectPinString('PA0(WKUP)(#010)->3V3')?.normalizedPinNumber, '10');

  const root = mkdtempSync(join(tmpdir(), 'ow-p422-pin10-'));
  try {
    const proj = makeTempProject(root, 'p422-pin10');
    const store = new WorkflowStore(join(root, 'state'));
    const regBadPin = makeInterceptedInspectRegistry((args, out) => {
      if (args.pinOffset === 32) {
        const comp = (out.components as Array<Record<string, unknown>>)[0];
        const pins = [...(comp.pins as string[])];
        pins[0] = 'BROKEN_PIN_WITHOUT_NUM->3V3';
        comp.pins = pins;
      }
      return out;
    });
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      registry: regBadPin,
      allowedRoots: [root],
      snapshotProvider: async () => makeBaseSnapshot('p422-pin10', [makeStm32Component(48)]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.report?.inspectTruncated, true);
    assert.ok(res.report?.coverageGaps.some((g) => g.code === 'INSPECT_TRUNCATED'));
    assert.ok(readAuditEvents(store).some((e) => e.event === 'INSPECT_PAGINATION_INTEGRITY_ERROR'));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-PIN-11: normal multi-component pagination including alphanumeric connector pins produces zero false positives', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-pin11-'));
  try {
    const proj = makeTempProject(root, 'p422-pin11');
    const store = new WorkflowStore(join(root, 'state'));
    const snap = makeBaseSnapshot('p422-pin11', [
      makeStm32Component(48),
      {
        uniqueId: 'usbc1',
        designator: 'USBC1',
        partNumber: 'TYPE-C-31-M-12',
        displayName: 'TYPE-C-31-M-12',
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
      store,
      allowedRoots: [root],
      snapshotProvider: async () => snap,
    });
    assert.equal(res.state, 'SUCCEEDED');
    assert.equal(res.completeness, 'COMPLETE');
    assert.equal(res.report?.inspectTruncated, false);
    assert.equal(res.report?.coverageGaps.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('P4.2.2-PIN-12: Context UTF-8 byte budget overflow during pin pagination remains strictly fail-closed', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ow-p422-pin12-'));
  try {
    const proj = makeTempProject(root, 'p422-pin12');
    const store = new WorkflowStore(join(root, 'state'));
    const res = await runPlannedAgent({
      projectPath: proj,
      task: '执行完整的只读电路安全审查',
      store,
      allowedRoots: [root],
      maxContextBytes: 2560,
      snapshotProvider: async () => makeBaseSnapshot('p422-pin12', [makeStm32Component(64)]),
    });
    assert.equal(res.state, 'DEGRADED');
    assert.equal(res.completeness, 'PARTIAL_DEGRADED');
    assert.equal(res.stepResults.step_inspect.status, 'DEGRADED');
    assert.equal(res.stepResults.step_inspect.errorCode, 'CONTEXT_BUDGET_EXCEEDED');
    assert.ok((res.contextBudget?.estimatedBytes ?? 0) <= 2560);
    assert.ok(
      res.report?.coverageGaps.some((g) => g.code === 'CONTEXT_BUDGET_EXCEEDED') ||
        (res.report?.budgetOverflowDiagnostics?.length ?? 0) > 0,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
