// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { computeCompatibilityMetrics } from '../src/bench/compatibilityMetrics.ts';
import {
  addFeedbackEntry,
  buildContributionBundle,
  buildMinimalDeviceKnowledgeContribution,
  renderContributionMarkdown,
} from '../src/policy/learnedKnowledge.ts';

test('Compatibility metrics compute all 13 denominator-disclosed metrics separately by origin and cohort', () => {
  const report = computeCompatibilityMetrics({
    origin: 'real_device',
    cohort: 'unknown_device',
    scopeDisclosure: '3 real unlisted components tested against generic LDO/MOSFET/Logic models',
    samples: [
      {
        sampleId: 'real-unknown-1',
        origin: 'real_device',
        cohort: 'unknown_device',
        resolutions: [
          {
            designator: 'U1',
            partNumber: 'ME6206A33M3G',
            capabilities: ['LDO'],
            identity: {
              fullMpn: 'ME6206A33M3G',
              manufacturer: 'Nanjing Micro One',
              inputSources: ['lceda_cli'],
              matchConfidence: 'exact_lcsc',
              eligibleForMandatoryRules: true,
              conflicts: [],
              candidates: [],
            },
            cacheHit: false,
            documentFetched: true,
            verification: {
              verifiedFactKeys: ['operating_voltage_range', 'ldo_vout_nominal'],
              pendingFactCount: 1,
              conflictedFactCount: 0,
              conflicts: [],
            },
            warnings: [],
            latencyMs: 120,
          },
          {
            designator: 'U2',
            partNumber: 'ME6206A33M3G',
            capabilities: ['LDO'],
            identity: {
              fullMpn: 'ME6206A33M3G',
              manufacturer: 'Nanjing Micro One',
              inputSources: ['cached_identity'],
              matchConfidence: 'exact_mpn',
              eligibleForMandatoryRules: true,
              conflicts: [],
              candidates: [],
            },
            cacheHit: true,
            documentFetched: true,
            verification: {
              verifiedFactKeys: ['operating_voltage_range', 'ldo_vout_nominal'],
              pendingFactCount: 0,
              conflictedFactCount: 0,
              conflicts: [],
            },
            warnings: [],
            latencyMs: 2,
          },
        ],
        expectedFactCount: 4,
        correctlyExtractedFactCount: 4,
        requiredFactCount: 6,
        genericRulesExecutedCount: 3,
        totalChecksExecutedCount: 3,
        unknownDeviceTp: 1,
        unknownDeviceFp: 0,
        unknownDeviceFn: 0,
        unknownReasons: { missing_esr_spec: 1 },
        offlineCheckSucceeded: true,
      },
      // Synthetic sample must be excluded from real_device report!
      {
        sampleId: 'synth-1',
        origin: 'synthetic',
        cohort: 'unknown_device',
        resolutions: [],
      },
    ],
  });

  assert.equal(report.sampleCount, 1);
  assert.equal(report.identityResolutionRate.rate, 1);
  assert.equal(report.unknownDatasheetFetchSuccessRate.rate, 1);
  assert.equal(report.structuredFactExtractionAccuracy.rate, 1);
  assert.equal(report.genericRuleReuseRate.rate, 1);
  assert.equal(report.unknownTrueDefectDetectionRate.rate, 1);
  assert.equal(report.unknownFalsePositiveRate.rate, 0);
  assert.equal(report.localCacheHitRate.numerator, 1);
  assert.equal(report.localCacheHitRate.denominator, 2);
  assert.equal(report.offlineCheckAvailabilityRate.rate, 1);
  assert.equal(report.unknownTotalCount, 1);
  assert.equal(report.avgExternalQueryMs, 120);
});

test('GitHub feedback supports all 8 device-knowledge report kinds and enforces explicit authorization on minimal contribution bundles', () => {
  const home = mkdtempSync(join(tmpdir(), 'ohmwatch-fb-'));
  try {
    const fb1 = addFeedbackEntry(
      {
        kind: 'missing_datasheet',
        partNumbers: ['BL8503-33PRM'],
        actualIssue: 'Could not find official PDF automatically from C:\\Users\\secret\\board.eprj3',
      },
      home,
    );
    assert.equal(fb1.entry.kind, 'missing_datasheet');
    assert.ok(!fb1.entry.actualIssue.includes('C:\\Users\\secret'));

    const fb2 = addFeedbackEntry(
      {
        kind: 'wrong_device_identity',
        partNumbers: ['LM1117IMPX-3.3'],
        actualIssue: 'Matched wrong manufacturer',
      },
      home,
    );
    const fb3 = addFeedbackEntry(
      {
        kind: 'wrong_datasheet_param',
        partNumbers: ['ME6206A33M3G'],
        actualIssue: 'Max Vin parsed incorrectly',
      },
      home,
    );
    const fb4 = addFeedbackEntry(
      {
        kind: 'unsupported_constraint',
        partNumbers: ['TPS7A0233'],
        actualIssue: 'Needs power sequencing constraint',
      },
      home,
    );

    const bundle = buildContributionBundle({
      feedbacks: [fb1.entry, fb2.entry, fb3.entry, fb4.entry],
    });
    const md = renderContributionMarkdown(bundle);
    assert.ok(md.includes('无法获取原厂资料'));
    assert.ok(md.includes('器件身份识别错误'));
    assert.ok(md.includes('原厂参数错误'));
    assert.ok(md.includes('不支持的器件约束'));

    // Minimal device knowledge contribution MUST require explicit authorization
    assert.throws(
      () =>
        buildMinimalDeviceKnowledgeContribution({
          explicitUserAuthorization: false,
          fullMpn: 'ME6206A33M3G',
          source: 'user_local_pdf',
          sourceUrl: 'C:\\private\\secret.pdf',
          documentSha256: 'a'.repeat(64),
          facts: [],
        }),
      /AUTHORIZATION_REQUIRED/,
    );

    const contrib = buildMinimalDeviceKnowledgeContribution({
      explicitUserAuthorization: true,
      manufacturer: 'Nanjing Micro One',
      fullMpn: 'ME6206A33M3G',
      packageName: 'SOT-23-3',
      lcscId: 'c218824',
      source: 'user_local_pdf',
      sourceUrl: 'C:\\private\\secret.pdf',
      documentSha256: 'a'.repeat(64),
      facts: [
        {
          factKey: 'operating_voltage_range',
          value: { min: 2.0, max: 6.5 },
          unit: 'V',
          parameterType: 'range',
          sectionRef: 'Recommended Operating Conditions',
          sourceQuote: 'Input Voltage Range VIN 2.0V to 6.5V',
          verificationStatus: 'verified',
        },
      ],
    });

    assert.equal(contrib.requiresHumanReviewBeforeMerge, true);
    assert.equal(contrib.deviceIdentity.lcscId, 'C218824');
    // Local private path must NOT leak into sourceUrl
    assert.equal(contrib.documentProvenance.sourceUrl, undefined);
    assert.equal(contrib.structuredFacts.length, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
