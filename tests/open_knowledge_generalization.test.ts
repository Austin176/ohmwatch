// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { BUILTIN_DATASHEET_PROFILES } from '../src/datasheet/builtinProfiles.ts';
import type { ProjectComponent, ProjectSnapshot } from '../src/collector/lcedaCollector.ts';
import {
  DATASHEET_EXTRACTOR_VERSION,
  extractStructuredFactsFromText,
} from '../src/datasheet/datasheetExtractor.ts';
import {
  analyzeOrderingSuffix,
  canReuseFactsAcrossSuffix,
  resolveOpenDeviceIdentity,
} from '../src/datasheet/deviceIdentity.ts';
import {
  evaluateDeclarativeConstraints,
  validateDeclarativeConstraint,
  type DeclarativeConstraint,
} from '../src/datasheet/declarativeConstraints.ts';
import {
  clearDynamicKnowledgeCache,
  lookupDynamicKnowledgeEntry,
  markDynamicKnowledgeForRevalidation,
  upsertDynamicKnowledgeEntry,
} from '../src/datasheet/dynamicCache.ts';
import { runAdaptiveAudit } from '../src/datasheet/dynamicPipeline.ts';
import { auditBuiltinProfileEvidence } from '../src/datasheet/evidenceAudit.ts';
import { verifyExtractedDeviceFacts } from '../src/datasheet/factVerifier.ts';
import type {
  DeviceKnowledgeSourceAdapter,
  PublicDeviceQuery,
  SourceAdapterLookupResult,
} from '../src/datasheet/sourceAdapters.ts';

function buildSnap(name: string, components: ProjectComponent[]): ProjectSnapshot {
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
    projectName: name,
    capturedAt: '2026-12-09T00:00:00.000Z',
    netlistSource: 'jlceda_netlist_v2',
    components,
    nets: Array.from(netMap.entries()).map(([n, pins]) => ({ name: n, pins })),
    schDrcPassed: true,
    schDrcStrictPassed: true,
    schDrcItems: [],
    pcbDrcState: 'clean',
    pcbDrcItems: [],
  };
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf-8').digest('hex');
}

function makeMockCliAdapter(
  records: Record<string, { lcscId?: string; manufacturer?: string; partNumber: string; packageName?: string; datasheetUrl?: string; description?: string }[]>,
  shouldFail = false,
): DeviceKnowledgeSourceAdapter {
  return {
    id: 'lceda_cli',
    priority: 20,
    requiresNetwork: true,
    async lookup(query: PublicDeviceQuery): Promise<SourceAdapterLookupResult> {
      if (shouldFail) {
        return {
          source: 'lceda_cli',
          status: 'error',
          candidates: [],
          warnings: ['Mock LCSC CLI unavailable'],
          latencyMs: 5,
        };
      }
      const key = (query.partNumber || query.lcscId || '').trim().toUpperCase();
      const hits = records[key] ?? [];
      return {
        source: 'lceda_cli',
        status: hits.length > 0 ? 'ok' : 'not_found',
        candidates: hits.map((h, i) => ({
          queryIndex: i,
          lcscId: h.lcscId,
          manufacturer: h.manufacturer,
          partNumber: h.partNumber,
          packageName: h.packageName,
          datasheetUrl: h.datasheetUrl,
          description: h.description,
          source: 'lceda-cli' as const,
        })),
        warnings: [],
        latencyMs: 4,
      };
    },
  };
}

function makeMockUrlAdapter(docsByUrl: Record<string, string>): DeviceKnowledgeSourceAdapter {
  return {
    id: 'official_datasheet_url',
    priority: 30,
    requiresNetwork: true,
    async lookup(query: PublicDeviceQuery): Promise<SourceAdapterLookupResult> {
      const url = query.datasheetUrl ?? '';
      const text = docsByUrl[url];
      if (!text) {
        return {
          source: 'official_datasheet_url',
          status: 'error',
          candidates: [],
          warnings: [`Mock HTTP 404 for ${url}`],
          latencyMs: 3,
        };
      }
      const buf = Buffer.from(text, 'utf-8');
      return {
        source: 'official_datasheet_url',
        status: 'ok',
        candidates: [],
        document: {
          source: 'official_datasheet_url',
          sourceUrl: url,
          mimeType: 'text/plain',
          sha256: sha256Text(text),
          buffer: buf,
          textContent: text,
          fetchedAt: new Date().toISOString(),
          cached: false,
        },
        warnings: [],
        latencyMs: 6,
      };
    },
  };
}

test('Phase 1: Builtin profile evidence audit is honest and detects zero physics conflicts', () => {
  const report = auditBuiltinProfileEvidence();
  assert.equal(report.totalProfiles, 224);
  assert.equal(report.physicsConflictCount, 0);
  assert.equal(report.missingCitationCount, 0);
  assert.equal(report.verifiedWithProvenanceCount, 133);
  assert.ok(report.records.every(r => r.status !== 'VERIFIED_WITH_PROVENANCE' || r.hasDocumentSha256));
  assert.equal(report.records.find(r => r.profileId === 'STM32F1-MCU')?.status, 'CITED_PENDING_DOCUMENT_HASH');
  for (const id of ['SN74LS04-LOGIC', 'SN74HCT04-LOGIC', 'CD4001B-LOGIC', 'TPS62825-DMQ', 'TPS62867-RQY']) {
    const rec = report.records.find((r) => r.profileId === id);
    assert.ok(rec?.hasDocumentSha256 && rec.citationCount > 0);
  }
  assert.equal(report.citedPendingHashCount, 91);
  const verified = BUILTIN_DATASHEET_PROFILES.find(p => p.profileId === 'SN74LS04-LOGIC')!;
  const invalid = auditBuiltinProfileEvidence([{...verified, documentSha256: 'invalid'}, {...verified, manufacturer: '   '}]);
  assert.equal(invalid.verifiedWithProvenanceCount, 0);
});

test('[Test 1 - Ablation / mocked_adapter] Removing builtin AMS1117-3V3-LDO recovers facts dynamically and catches overvoltage', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'ohmwatch-test1-'));
  try {
    const dsText = [
      'AMS1117-3.3 SOT-223 1A Low Dropout Voltage Regulator - Advanced Monolithic Systems Rev 1.4',
      'Absolute Maximum Ratings',
      'Input Voltage VIN -0.3 to 15V',
      'Recommended Operating Conditions',
      'Operating Input Voltage Range VIN 4.75V to 12V',
      'Electrical Characteristics',
      'Output Voltage VOUT 3.3V',
      'Dropout Voltage max 1.3V (IOUT = 1A)',
      'Thermal Information',
      'RthetaJA 90 C/W',
    ].join('\n');

    const snap = buildSnap('ablation-ams1117', [
      {
        uniqueId: 'u1',
        designator: 'U1',
        partNumber: 'AMS1117-3.3',
        displayName: 'AMS1117-3.3',
        manufacturer: 'AMS',
        footprint: 'SOT-223',
        pins: [
          { number: '3', name: 'VIN', net: '24V' },
          { number: '2', name: 'VOUT', net: '3V3' },
          { number: '1', name: 'GND', net: 'GND' },
        ],
      },
    ]);

    const res = await runAdaptiveAudit(snap, {
      scanMode: 'dynamic',
      dynamicCacheDir: cacheDir,
      disableBuiltinProfiles: ['AMS1117-3V3-LDO'],
      adapters: {
        cliLookup: makeMockCliAdapter({
          'AMS1117-3.3': [
            {
              lcscId: 'C6186',
              manufacturer: 'AMS',
              partNumber: 'AMS1117-3.3',
              packageName: 'SOT-223',
              datasheetUrl: 'https://example.org/ams1117.txt',
              description: '3.3V 1A LDO linear regulator',
            },
          ],
        }),
        datasheetUrl: makeMockUrlAdapter({ 'https://example.org/ams1117.txt': dsText }),
      },
    });

    assert.equal(res.resolutions.length, 1);
    assert.ok(res.resolutions[0].verification?.verifiedFactKeys.includes('operating_voltage_range'));
    assert.ok(res.findings.some((f) => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE'));
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('[Tests 2, 3, 4 - Holdout / mocked_adapter] Never-included LDO, MOSFET, and Digital Logic reuse existing generic models with 0 FP on valid circuits', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'ohmwatch-test2-'));
  try {
    // 3 holdout families from 3 distinct manufacturers: MicroOne LDO, Diodes MOSFET, TI Logic
    const me6206Doc = [
      'ME6206A33M3G SOT-23-3 Low Dropout Regulator - Nanjing Micro One Rev 2.1',
      'Absolute Maximum Ratings',
      'Input Voltage VIN -0.3 to 7.0V',
      'Recommended Operating Conditions',
      'Input Voltage Range VIN 2.0V to 6.5V',
      'Electrical Characteristics',
      'Output Voltage VOUT 3.3V',
      'Dropout Voltage max 0.35V (IOUT = 100mA)',
      'Thermal Information',
      'RthetaJA 250 C/W',
    ].join('\n');

    const mosfetDoc = [
      '2N7002K SOT-23 N-Channel Enhancement Mode MOSFET - Diodes Incorporated Rev 3.0',
      'Absolute Maximum Ratings',
      'Drain-Source Voltage VDSS 60V',
      'Gate-Source Voltage VGSS ±20V',
      'Continuous Drain Current ID 300mA',
      'Electrical Characteristics',
      'RDS(on) VGS = 10V max 2.0 Ohm',
    ].join('\n');

    const logicDoc = [
      'SN74LVC1G08DBVR SOT-23-5 Single 2-Input Positive-AND Gate - Texas Instruments Rev Y',
      'Absolute Maximum Ratings',
      'Supply Voltage VCC -0.5 to 6.5V',
      'Recommended Operating Conditions',
      'Supply Voltage VCC 1.65V to 5.5V',
      '5V-tolerant inputs up to 5.5V',
    ].join('\n');

    const cliAdapter = makeMockCliAdapter({
      ME6206A33M3G: [
        {
          lcscId: 'C218824',
          manufacturer: 'Nanjing Micro One',
          partNumber: 'ME6206A33M3G',
          packageName: 'SOT-23-3',
          datasheetUrl: 'https://example.org/me6206.txt',
          description: '3.3V LDO linear regulator',
        },
      ],
      '2N7002K': [
        {
          lcscId: 'C393944',
          manufacturer: 'Diodes Incorporated',
          partNumber: '2N7002K',
          packageName: 'SOT-23',
          datasheetUrl: 'https://example.org/2n7002k.txt',
          description: '60V N-Channel MOSFET',
        },
      ],
      SN74LVC1G08DBVR: [
        {
          lcscId: 'C7820',
          manufacturer: 'Texas Instruments',
          partNumber: 'SN74LVC1G08DBVR',
          packageName: 'SOT-23-5',
          datasheetUrl: 'https://example.org/sn74lvc1g08.txt',
          description: 'Single 2-input AND logic gate',
        },
      ],
    });
    const urlAdapter = makeMockUrlAdapter({
      'https://example.org/me6206.txt': me6206Doc,
      'https://example.org/2n7002k.txt': mosfetDoc,
      'https://example.org/sn74lvc1g08.txt': logicDoc,
    });

    // Faulty board: ME6206 overvolted at 12V, 2N7002K gate underdriven at 3.3V (needs 10V VgsTest)
    const faultySnap = buildSnap('holdout-faulty', [
      {
        uniqueId: 'u_ldo',
        designator: 'U1',
        partNumber: 'ME6206A33M3G',
        displayName: 'ME6206A33M3G',
        footprint: 'SOT-23-3',
        pins: [
          { number: '3', name: 'VIN', net: '12V' },
          { number: '2', name: 'VOUT', net: '3V3' },
          { number: '1', name: 'GND', net: 'GND' },
        ],
      },
      {
        uniqueId: 'q_mos',
        designator: 'Q1',
        partNumber: '2N7002K',
        displayName: '2N7002K',
        footprint: 'SOT-23',
        pins: [
          { number: '1', name: 'G', net: '3V3' },
          { number: '3', name: 'D', net: '12V' },
          { number: '2', name: 'S', net: 'GND' },
        ],
      },
    ]);

    const faultyRes = await runAdaptiveAudit(faultySnap, {
      scanMode: 'dynamic',
      dynamicCacheDir: cacheDir,
      adapters: { cliLookup: cliAdapter, datasheetUrl: urlAdapter },
    });

    assert.ok(faultyRes.findings.some((f) => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE' && f.designators.includes('U1')));
    assert.ok(faultyRes.findings.some((f) => f.ruleId === 'DS-MOSFET-INSUFFICIENT-VGS' && f.designators.includes('Q1')));

    // Second scan on a valid non-standard circuit (5V-tolerant 3.3V logic + legal 5V->3.3V LDO):
    // verifies cache hit AND 0 FP on valid non-standard circuit!
    const validSnap = buildSnap('holdout-valid', [
      {
        uniqueId: 'u_ldo2',
        designator: 'U1',
        partNumber: 'ME6206A33M3G',
        displayName: 'ME6206A33M3G',
        footprint: 'SOT-23-3',
        pins: [
          { number: '3', name: 'VIN', net: '5V' },
          { number: '2', name: 'VOUT', net: '3V3' },
          { number: '1', name: 'GND', net: 'GND' },
        ],
      },
      {
        uniqueId: 'u_logic',
        designator: 'U2',
        partNumber: 'SN74LVC1G08DBVR',
        displayName: 'SN74LVC1G08DBVR',
        footprint: 'SOT-23-5',
        pins: [
          { number: '5', name: 'VCC', net: '3V3' },
          { number: '3', name: 'GND', net: 'GND' },
          { number: '1', name: 'A', net: 'SIG_5V_IN' },
          { number: '2', name: 'B', net: '3V3' },
          { number: '4', name: 'Y', net: 'OUT_SIG' },
        ],
      },
    ]);

    const validRes = await runAdaptiveAudit(validSnap, {
      scanMode: 'dynamic',
      dynamicCacheDir: cacheDir,
      adapters: { cliLookup: cliAdapter, datasheetUrl: urlAdapter },
    });

    assert.equal(
      validRes.findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length,
      0,
    );

    // Offline quick mode reuses cached verified ME6206A33M3G knowledge with zero network calls!
    const offlineRes = await runAdaptiveAudit(faultySnap, {
      scanMode: 'quick',
      dynamicCacheDir: cacheDir,
    });
    assert.equal(offlineRes.externalQueryCount, 0);
    assert.ok(offlineRes.findings.some((f) => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE' && f.designators.includes('U1')));
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('[Tests 5, 6 - Identity] Same-name multi-manufacturer conflict and strict ordering suffix rules', () => {
  // Test 5: Ambiguous manufacturer for same MPN across two manufacturers
  const ambiguous = resolveOpenDeviceIdentity({
    inputs: [{ source: 'schematic_field', fullMpn: 'LM1117IMPX-3.3' }],
    cliCandidates: [
      { queryIndex: 0, lcscId: 'C1001', manufacturer: 'Texas Instruments', partNumber: 'LM1117IMPX-3.3', source: 'lceda-cli' },
      { queryIndex: 0, lcscId: 'C1002', manufacturer: 'HGSEMI', partNumber: 'LM1117IMPX-3.3', source: 'lceda-cli' },
    ],
  });
  assert.equal(ambiguous.eligibleForMandatoryRules, false);
  assert.ok(ambiguous.conflicts.some((c) => c.includes('AMBIGUOUS_MANUFACTURER')));

  // Test 6: Never blindly strip ordering suffixes!
  const diffVolt = canReuseFactsAcrossSuffix({
    sourceMpn: 'AMS1117-3.3',
    targetMpn: 'AMS1117-5.0',
    sourceManufacturer: 'AMS',
    targetManufacturer: 'AMS',
    constraintKind: 'ldo_vout_nominal',
  });
  assert.equal(diffVolt.allowed, false);

  const unprovenSuffix = canReuseFactsAcrossSuffix({
    sourceMpn: 'SN74LVC1G08DBVR',
    targetMpn: 'SN74LVC1G08DBVT',
    sourceManufacturer: 'Texas Instruments',
    targetManufacturer: 'Texas Instruments',
    constraintKind: 'operating_voltage_range',
  });
  assert.equal(unprovenSuffix.allowed, false);

  // Allowed ONLY with explicit ordering-information equivalence evidence
  const provenSuffix = canReuseFactsAcrossSuffix({
    sourceMpn: 'SN74LVC1G08DBVR',
    targetMpn: 'SN74LVC1G08DBVT',
    sourceManufacturer: 'Texas Instruments',
    targetManufacturer: 'Texas Instruments',
    constraintKind: 'operating_voltage_range',
    equivalenceEvidence: {
      basePartNumber: 'SN74LVC1G08',
      documentedSuffixes: ['SN74LVC1G08DBVR', 'SN74LVC1G08DBVT'],
      unaffectedConstraints: ['operating_voltage_range'],
      sourceRef: 'TI Package Option Addendum (R=3000 reel, T=250 reel)',
    },
  });
  assert.equal(provenSuffix.allowed, true);
  assert.equal(analyzeOrderingSuffix('AMS1117-3.3-TR').voltageVariantToken, '3.3');
});

test('[Tests 7, 8 - Niche domestic IC & User local PDF] Offline local datasheet parsing for BL8503-33PRM', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ohmwatch-localpdf-'));
  try {
    const localDocPath = join(tmpDir, 'BL8503-33PRM.txt');
    writeFileSync(
      localDocPath,
      [
        'BL8503-33PRM SOT-89 High Voltage LDO - Shanghai Belling Rev 1.2',
        'Absolute Maximum Ratings',
        'Input Voltage VIN -0.3 to 18V',
        'Recommended Operating Conditions',
        'Operating Input Voltage VIN 3.6V to 15V',
        'Electrical Characteristics',
        'Output Voltage VOUT 3.3V',
      ].join('\n'),
      'utf-8',
    );

    const snap = buildSnap('domestic-bl8503', [
      {
        uniqueId: 'u_bl',
        designator: 'U1',
        partNumber: 'BL8503-33PRM',
        displayName: 'BL8503-33PRM',
        manufacturer: 'Shanghai Belling',
        footprint: 'SOT-89',
        pins: [
          { number: '2', name: 'VIN', net: '24V' },
          { number: '3', name: 'VOUT', net: '3V3' },
          { number: '1', name: 'GND', net: 'GND' },
        ],
      },
    ]);

    const res = await runAdaptiveAudit(snap, {
      scanMode: 'dynamic',
      dynamicCacheDir: join(tmpDir, 'cache'),
      localDatasheets: { 'BL8503-33PRM': localDocPath },
      sourceOptions: { offlineOnly: true },
    });

    assert.equal(res.externalQueryCount, 0);
    assert.equal(res.resolutions.length, 1);
    assert.equal(res.resolutions[0].documentFetched, true);
    assert.ok(res.findings.some((f) => f.ruleId === 'ELEC-POWER-VOLTAGE-RANGE'));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('[Tests 9, 10, 11, 12 - Fixed Datasheet] Table parsing, footnotes, typ-vs-max discipline, conflict detection, and partial fact execution', () => {
  // Tests 9 & 10: Multi-column table + footnotes + typ-only dropout NOT promoted to verified max!
  const tableDoc = [
    'RT9013-33GB SOT-23-5 500mA LDO Regulator - Richtek Rev 05',
    'Recommended Operating Conditions',
    'Parameter             MIN   TYP   MAX   Unit',
    'Supply Voltage VIN    2.2   —     5.5   V (1)',
    'Electrical Characteristics',
    'Output Voltage VOUT 3.3V',
    'Dropout Voltage typ 250mV (IOUT = 500mA) (2)',
    '(1) Minimum input voltage must exceed VOUT + VDO.',
    '(2) Typical value measured at TA = 25C; not production max guaranteed.',
  ].join('\n');

  const identity = resolveOpenDeviceIdentity({
    inputs: [{ source: 'manufacturer_mpn', manufacturer: 'Richtek', fullMpn: 'RT9013-33GB', packageName: 'SOT-23-5' }],
  });
  const pdfIndex = { documentSha256: sha256Text(tableDoc), pages: [tableDoc] };
  const extraction = extractStructuredFactsFromText({
    text: tableDoc, pdfIndex,
    documentSha256: sha256Text(tableDoc),
    source: 'user_local_pdf',
    targetMpn: 'RT9013-33GB',
    basePartNumber: 'RT9013',
    targetManufacturer: 'Richtek',
  });

  const opFact = extraction.facts.find((f) => f.factKey === 'operating_voltage_range');
  assert.ok(opFact);
  assert.deepEqual(opFact.value, { min: 2.2, max: 5.5 });
  assert.ok(opFact.footnoteRefs?.includes('1'));
  assert.ok(opFact.footnoteTexts?.some((t) => t.includes('VOUT + VDO')));

  const dropFact = extraction.facts.find((f) => f.factKey === 'ldo_dropout_voltage');
  assert.ok(dropFact);
  assert.equal(dropFact.parameterType, 'typ');

  const verification = verifyExtractedDeviceFacts({ identity, extraction, pdfIndex });
  assert.ok(verification.verifiedFactKeys.includes('operating_voltage_range'));
  // typ dropout stays pending_verification (NEVER promoted to guaranteed bound!)
  assert.ok(
    verification.pendingFacts.some(
      (f) => f.factKey === 'ldo_dropout_voltage' && f.verificationReasons.includes('TYPICAL_VALUE_NOT_GUARANTEED_BOUND'),
    ),
  );
  // Test 12: Partial profile still compiles with verified operatingRange even though dropout/thermal are missing!
  assert.ok(verification.compiledProfile?.voltageConstraints?.operatingRange);
  assert.equal(verification.compiledProfile?.linearRegulator, undefined);

  // Test 11: Contradictory datasheet values -> conflicted!
  const conflictDoc = [
    'RT9013-33GB Richtek SOT-23-5',
    'Recommended Operating Conditions',
    'Input Voltage Range VIN 2.2V to 5.5V',
    'Input Voltage Range VIN 3.0V to 12.0V',
  ].join('\n');
  const conflictIndex = { documentSha256: sha256Text(conflictDoc), pages: [conflictDoc] };
  const conflictExt = extractStructuredFactsFromText({
    text: conflictDoc, pdfIndex: conflictIndex,
    documentSha256: sha256Text(conflictDoc),
    source: 'user_local_pdf',
    targetMpn: 'RT9013-33GB',
    basePartNumber: 'RT9013',
  });
  const conflictVer = verifyExtractedDeviceFacts({ identity, extraction: conflictExt, pdfIndex: conflictIndex });
  assert.ok(conflictVer.conflictedFacts.some((f) => f.factKey === 'operating_voltage_range'));
  assert.equal(conflictVer.verifiedFactKeys.includes('operating_voltage_range'), false);
});

test('[Tests 13, 14, 15 - Failures & Cache] Unreachable URL, CLI failure graceful degradation, anti-downgrade, and cache invalidation', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'ohmwatch-fail-'));
  try {
    const snap = buildSnap('degrade-board', [
      {
        uniqueId: 'u_unk',
        designator: 'U1',
        partNumber: 'UNKNOWN_CHIP_999',
        displayName: 'UNKNOWN_CHIP_999',
        pins: [
          { number: '1', name: 'VCC', net: '3V3' },
          { number: '2', name: 'GND', net: 'GND' },
          { number: '3', name: 'OUT', net: 'N1' },
          { number: '4', name: 'EN', net: '3V3' },
        ],
      },
      {
        uniqueId: 'led1',
        designator: 'LED1',
        partNumber: 'LED_RED',
        displayName: 'LED',
        pins: [
          { number: '1', name: 'A', net: '5V' },
          { number: '2', name: 'K', net: 'GND' },
        ],
      },
    ]);

    // Test 14: CLI failure still returns deterministic base findings (LED current limit!)
    const cliFailRes = await runAdaptiveAudit(snap, {
      scanMode: 'dynamic',
      dynamicCacheDir: cacheDir,
      adapters: {
        cliLookup: makeMockCliAdapter({}, true),
        datasheetUrl: makeMockUrlAdapter({}),
      },
    });
    assert.ok(cliFailRes.findings.some((f) => f.ruleId === 'ELEC-LED-CURRENT-LIMIT'));
    assert.ok(cliFailRes.warnings.some((w) => w.includes('Mock LCSC CLI unavailable')));

    // Test 13: Unreachable datasheet URL degrades cleanly
    const urlFailRes = await runAdaptiveAudit(snap, {
      scanMode: 'dynamic',
      dynamicCacheDir: cacheDir,
      adapters: {
        cliLookup: makeMockCliAdapter({
          UNKNOWN_CHIP_999: [
            {
              lcscId: 'C999999',
              manufacturer: 'Acme',
              partNumber: 'UNKNOWN_CHIP_999',
              datasheetUrl: 'https://example.org/missing.pdf',
            },
          ],
        }),
        datasheetUrl: makeMockUrlAdapter({}),
      },
    });
    assert.ok(urlFailRes.findings.some((f) => f.ruleId === 'ELEC-LED-CURRENT-LIMIT'));
    assert.ok(urlFailRes.warnings.some((w) => w.includes('404')));

    // Test 15: Cache anti-downgrade & invalidation
    const sha1 = sha256Text('doc-v1');
    const sha2 = sha256Text('doc-v2');
    const first = upsertDynamicKnowledgeEntry(
      {
        manufacturer: 'TI',
        fullMpn: 'TPS7A0233PDBVR',
        packageName: 'SOT-23-5',
        datasheetRevision: 'Rev A',
        documentSha256: sha1,
        extractorVersion: DATASHEET_EXTRACTOR_VERSION,
        trustTier: 'local_dynamic_verified',
        source: 'official_datasheet_url',
        conflicts: [],
        verifiedFacts: [],
        pendingFacts: [],
      },
      { cacheDir },
    );
    assert.equal(first.saved, true);

    // Lower-trust entry must NOT overwrite verified entry
    const downgrade = upsertDynamicKnowledgeEntry(
      {
        manufacturer: 'TI',
        fullMpn: 'TPS7A0233PDBVR',
        packageName: 'SOT-23-5',
        documentSha256: sha2,
        extractorVersion: DATASHEET_EXTRACTOR_VERSION,
        trustTier: 'pending_verification',
        source: 'official_datasheet_url',
        conflicts: [],
        verifiedFacts: [],
        pendingFacts: [],
      },
      { cacheDir },
    );
    assert.equal(downgrade.saved, false);
    assert.ok(downgrade.rejectedReason?.includes('ANTI_DOWNGRADE'));

    // Document SHA-256 change triggers stale invalidation
    const staleBySha = lookupDynamicKnowledgeEntry({
      manufacturer: 'TI',
      fullMpn: 'TPS7A0233PDBVR',
      packageName: 'SOT-23-5',
      expectedDocumentSha256: sha2,
      cacheDir,
    });
    assert.equal(staleBySha.hit, false);
    assert.equal(staleBySha.staleReason, 'DOCUMENT_SHA256_CHANGED');

    // Manual revalidate invalidates cache
    const reval = markDynamicKnowledgeForRevalidation({ cacheDir, mpnFilter: 'TPS7A0233PDBVR' });
    assert.equal(reval.markedCount, 1);
    const afterReval = lookupDynamicKnowledgeEntry({
      manufacturer: 'TI',
      fullMpn: 'TPS7A0233PDBVR',
      packageName: 'SOT-23-5',
      cacheDir,
    });
    assert.equal(afterReval.hit, false);
    clearDynamicKnowledgeCache({ cacheDir });
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('[Tests 16, 17 - Declarative Constraints & Out-of-scope Device] Safe declarative constraint execution and zero fabrication for exotic devices', async () => {
  // Test 16: Safe declarative constraint catches missing output cap & rejects unverified/unsafe constraints
  const goodConstraint: DeclarativeConstraint = {
    id: 'c-cout-min',
    type: 'effective_capacitance_range',
    ruleCode: 'DECL-LDO-COUT-MIN',
    title: '未知 LDO 输出电容低于规格书下限',
    target: '^(VOUT|OUT)$',
    appliesTo: 'UNKNOWN_LDO_X',
    requiredFacts: ['ldo_min_output_cap_uf'],
    unit: 'uF',
    parameterType: 'min',
    params: { min: 1.0 },
    evidence: { sectionRef: 'Section 8.2.2', sourceQuote: 'Output capacitor minimum 1uF ceramic required.' },
    verificationStatus: 'verified',
    severity: 'high',
    suggestion: '请在 VOUT 对地放置至少 1µF 低 ESR 陶瓷电容。',
  };
  const unverifiedConstraint: DeclarativeConstraint = {
    ...goodConstraint,
    id: 'c-unverified',
    verificationStatus: 'pending_verification',
  };

  assert.equal(validateDeclarativeConstraint(goodConstraint).ok, true);
  assert.equal(validateDeclarativeConstraint({ ...goodConstraint, type: 'eval_js' }).ok, false);

  const comp: ProjectComponent = {
    uniqueId: 'u_decl',
    designator: 'U1',
    partNumber: 'UNKNOWN_LDO_X',
    displayName: 'UNKNOWN_LDO_X',
    pins: [
      { number: '1', name: 'VIN', net: '5V' },
      { number: '2', name: 'GND', net: 'GND' },
      { number: '3', name: 'VOUT', net: '3V3' },
    ],
  };
  const snap = buildSnap('decl-test', [comp]);

  // With verified fact present -> fires FAIL
  const evalWithFact = evaluateDeclarativeConstraints({
    snapshot: snap,
    comp,
    constraints: [goodConstraint, unverifiedConstraint],
    availableFactKeys: new Set(['ldo_min_output_cap_uf']),
  });
  assert.equal(evalWithFact.executedCount, 1);
  assert.equal(evalWithFact.skippedUnverifiedCount, 1);
  assert.equal(evalWithFact.findings.length, 1);
  assert.equal(evalWithFact.findings[0].ruleId, 'DECL-LDO-COUT-MIN');

  // Without required fact -> records UNKNOWN missing fact, zero fabricated FAIL!
  const evalMissingFact = evaluateDeclarativeConstraints({
    snapshot: snap,
    comp,
    constraints: [goodConstraint],
    availableFactKeys: new Set(['operating_voltage_range']),
  });
  assert.equal(evalMissingFact.findings.length, 0);
  assert.equal(evalMissingFact.unknownMissingFacts.length, 1);

  // Test 17: Completely out-of-scope exotic RF MMIC stays UNKNOWN / NOT_APPLICABLE, zero fabricated FAIL
  const rfSnap = buildSnap('out-of-scope-rf', [
    {
      uniqueId: 'u_rf',
      designator: 'U1',
      partNumber: 'SKY66112-11',
      displayName: 'SKY66112-11',
      footprint: 'MCM-16',
      pins: [
        { number: '1', name: 'VCC', net: '3V3' },
        { number: '2', name: 'GND', net: 'GND' },
        { number: '3', name: 'TX_IN', net: 'RF_TX' },
        { number: '4', name: 'ANT', net: 'RF_ANT' },
      ],
    },
  ]);
  const rfRes = await runAdaptiveAudit(rfSnap, {
    scanMode: 'deep',
    sourceOptions: { offlineOnly: true },
  });
  assert.equal(rfRes.findings.filter((f) => f.severity === 'critical' || f.severity === 'high').length, 0);
  assert.ok(rfRes.deepReviewRecommendations.some((r) => r.includes('SKY66112-11')));
});


test('dynamic external lookup enforces per-request timeout without hanging the scan', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'ow-dynamic-request-budget-'));
  try {
    const snapshot = buildSnap('external-request-budget', [
      { uniqueId: 'u1', designator: 'U1', partNumber: 'UNLISTED-CTRL-A', displayName: 'Unlisted controller A', pins: [{ number: '1', name: 'VCC', net: 'VCC' }, { number: '2', name: 'GND', net: 'GND' }, { number: '3', name: 'IO', net: 'IO' }] },
      { uniqueId: 'u2', designator: 'U2', partNumber: 'UNLISTED-CTRL-B', displayName: 'Unlisted controller B', pins: [{ number: '1', name: 'VCC', net: 'VCC' }, { number: '2', name: 'GND', net: 'GND' }, { number: '3', name: 'IO', net: 'IO' }] },
    ]);
    let calls = 0;
    const hangingCli = makeMockCliAdapter({});
    hangingCli.lookup = async () => {
      calls++;
      return new Promise<never>(() => {});
    };

    const startedAt = Date.now();
    const result = await runAdaptiveAudit(snapshot, {
      scanMode: 'dynamic',
      dynamicCacheDir: cacheDir,
      externalLookupBudgetMs: 2_000,
      externalRequestTimeoutMs: 60,
      maxConcurrentExternalRequests: 1,
      adapters: { cliLookup: hangingCli },
    });

    assert.equal(calls, 1, 'a request that ignores abort must not allow a second request to exceed the concurrency ceiling');
    assert.equal(result.externalQueryCount, 1);
    assert.equal(result.externalLookupTimedOutCount, 1);
    assert.equal(result.externalBudgetExhausted, false);
    assert.equal(result.externalLookupStopped, true);
    assert.equal(result.maxConcurrentExternalRequests, 1);
    assert.ok(Date.now() - startedAt < 600, 'timed-out external lookup must not hold the scan open');
    assert.ok(result.warnings.some((warning) => warning.includes('已停止本次扫描的后续外网请求')));
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('dynamic external lookup enforces a total scan budget and keeps prior results', async () => {
  const cacheDir = mkdtempSync(join(tmpdir(), 'ow-dynamic-total-budget-'));
  try {
    const snapshot = buildSnap('external-total-budget', [
      { uniqueId: 'u1', designator: 'U1', partNumber: 'UNLISTED-CTRL-A', displayName: 'Unlisted controller A', pins: [{ number: '1', name: 'VCC', net: 'VCC' }, { number: '2', name: 'GND', net: 'GND' }, { number: '3', name: 'IO', net: 'IO' }] },
      { uniqueId: 'u2', designator: 'U2', partNumber: 'UNLISTED-CTRL-B', displayName: 'Unlisted controller B', pins: [{ number: '1', name: 'VCC', net: 'VCC' }, { number: '2', name: 'GND', net: 'GND' }, { number: '3', name: 'IO', net: 'IO' }] },
      { uniqueId: 'u3', designator: 'U3', partNumber: 'UNLISTED-CTRL-C', displayName: 'Unlisted controller C', pins: [{ number: '1', name: 'VCC', net: 'VCC' }, { number: '2', name: 'GND', net: 'GND' }, { number: '3', name: 'IO', net: 'IO' }] },
    ]);
    let calls = 0;
    const slowCli = makeMockCliAdapter({});
    slowCli.lookup = async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 150));
      return { source: 'lceda_cli', status: 'offline', candidates: [], warnings: [], latencyMs: 150 };
    };

    const startedAt = Date.now();
    const result = await runAdaptiveAudit(snapshot, {
      scanMode: 'dynamic',
      dynamicCacheDir: cacheDir,
      externalLookupBudgetMs: 250,
      externalRequestTimeoutMs: 200,
      maxConcurrentExternalRequests: 1,
      adapters: { cliLookup: slowCli },
    });

    assert.equal(calls, 2, 'the second request should be bounded by the remaining total budget and the third should not start');
    assert.equal(result.externalQueryCount, 2);
    assert.equal(result.externalLookupTimedOutCount, 1);
    assert.equal(result.externalBudgetExhausted, true);
    assert.equal(result.externalLookupStopped, true);
    assert.ok(result.resolutions.length >= 2, 'results resolved before budget exhaustion must be retained');
    assert.ok(Date.now() - startedAt < 700, 'total external lookup budget must bound wall-clock scan delay');
    assert.ok(result.warnings.some((warning) => warning.includes('总预算')));
  } finally {
    rmSync(cacheDir, { recursive: true, force: true });
  }
});
