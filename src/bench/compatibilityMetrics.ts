// SPDX-License-Identifier: AGPL-3.0-only
import type { DynamicDeviceResolutionRecord } from '../datasheet/dynamicPipeline.ts';

export type CompatibilitySampleOrigin = 'real_device' | 'synthetic';
export type CompatibilityDeviceCohort = 'builtin_known' | 'unknown_device';
export interface RatioMetric { numerator: number; denominator: number; rate: number | null }

export interface CompatibilitySampleInput {
  sampleId: string; origin: CompatibilitySampleOrigin; cohort: CompatibilityDeviceCohort;
  resolutions: DynamicDeviceResolutionRecord[];
  expectedFactCount?: number; correctlyExtractedFactCount?: number; requiredFactCount?: number;
  genericRulesExecutedCount?: number; totalChecksExecutedCount?: number;
  unknownDeviceTp?: number; unknownDeviceFp?: number; unknownDeviceFn?: number;
  unknownReasons?: Record<string, number>; offlineCheckSucceeded?: boolean;
}
export interface CompatibilityMetricsReport {
  origin: CompatibilitySampleOrigin; cohort: CompatibilityDeviceCohort; sampleCount: number; scopeDisclosure: string;
  identityResolutionRate: RatioMetric; unknownDatasheetFetchSuccessRate: RatioMetric;
  structuredFactExtractionAccuracy: RatioMetric; evidenceMatchAccuracy: RatioMetric;
  verifiedFactCoverageRate: RatioMetric; genericRuleReuseRate: RatioMetric;
  unknownExecutableCheckInstances: number; unknownTrueDefectDetectionRate: RatioMetric;
  unknownFalsePositiveRate: RatioMetric; unknownTotalCount: number; unknownReasons: Record<string, number>;
  avgExternalQueryMs: number; localCacheHitRate: RatioMetric; offlineCheckAvailabilityRate: RatioMetric;
}

const ratio = (numerator: number, denominator: number): RatioMetric => ({
  numerator, denominator, rate: denominator > 0 ? Number((numerator / denominator).toFixed(4)) : null,
});

export function computeCompatibilityMetrics(params: {
  origin: CompatibilitySampleOrigin; cohort: CompatibilityDeviceCohort;
  samples: CompatibilitySampleInput[]; scopeDisclosure: string;
}): CompatibilityMetricsReport {
  const filtered = params.samples.filter((s) => s.origin === params.origin && s.cohort === params.cohort);
  let totalDevices = 0, exactId = 0, fetchAtt = 0, fetchOk = 0, expF = 0, corF = 0, extF = 0, verF = 0, reqF = 0;
  let genRules = 0, totChecks = 0, tp = 0, fp = 0, fn = 0, cacheHits = 0, extMs = 0, extN = 0, offT = 0, offP = 0;
  const unknownReasons: Record<string, number> = {};

  for (const s of filtered) {
    for (const r of s.resolutions) {
      totalDevices++;
      if (r.identity.eligibleForMandatoryRules) exactId++;
      if (r.cacheHit) cacheHits++;
      else { fetchAtt++; if (r.documentFetched) fetchOk++; extMs += r.latencyMs; extN++; }
      if (r.verification) {
        const v = r.verification.verifiedFactKeys.length;
        extF += v + r.verification.pendingFactCount + r.verification.conflictedFactCount;
        verF += v;
      }
    }
    expF += s.expectedFactCount ?? 0; corF += s.correctlyExtractedFactCount ?? 0; reqF += s.requiredFactCount ?? 0;
    genRules += s.genericRulesExecutedCount ?? 0; totChecks += s.totalChecksExecutedCount ?? 0;
    tp += s.unknownDeviceTp ?? 0; fp += s.unknownDeviceFp ?? 0; fn += s.unknownDeviceFn ?? 0;
    for (const [k, c] of Object.entries(s.unknownReasons ?? {})) unknownReasons[k] = (unknownReasons[k] ?? 0) + c;
    if (s.offlineCheckSucceeded !== undefined) { offT++; if (s.offlineCheckSucceeded) offP++; }
  }

  return {
    origin: params.origin, cohort: params.cohort, sampleCount: filtered.length, scopeDisclosure: params.scopeDisclosure,
    identityResolutionRate: ratio(exactId, totalDevices), unknownDatasheetFetchSuccessRate: ratio(fetchOk, fetchAtt),
    structuredFactExtractionAccuracy: ratio(corF, expF), evidenceMatchAccuracy: ratio(verF, extF),
    verifiedFactCoverageRate: ratio(verF, reqF), genericRuleReuseRate: ratio(genRules, totChecks),
    unknownExecutableCheckInstances: totChecks, unknownTrueDefectDetectionRate: ratio(tp, tp + fn),
    unknownFalsePositiveRate: ratio(fp, tp + fp), unknownTotalCount: Object.values(unknownReasons).reduce((a, b) => a + b, 0),
    unknownReasons, avgExternalQueryMs: extN > 0 ? Math.round(extMs / extN) : 0,
    localCacheHitRate: ratio(cacheHits, totalDevices), offlineCheckAvailabilityRate: ratio(offP, offT),
  };
}
