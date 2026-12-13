// SPDX-License-Identifier: AGPL-3.0-only
/** Backwards-compatible public facade for the OhmWatch datasheet engine (`src/datasheet/`). */

export { BUILTIN_DATASHEET_PROFILES } from './builtinProfiles.ts';
export {
  DATASHEET_COVERAGE_POLICY_VERSION, DATASHEET_TRUST_MODEL_VERSION,
  type ComponentDatasheetCoveragePolicy, type DatasheetCapacitorRatedVoltageConstraint,
  type DatasheetConstraintProfile, type DatasheetCoverageRequirement, type DatasheetProfileTrustLevel,
  type DatasheetVoltageConstraints, type EvaluatedDatasheetProfile, type LinearRegulatorThermalRule,
  type LoadProjectDatasheetProfilesWithTrustResult, type PinDatasheetRule, type RejectedProjectDatasheetProfile,
} from './types.ts';
export {
  getProfileCoveredRules, hasValidCapacitorRatedVoltage, hasValidEpConnection,
  hasValidLinearRegulator, hasValidPinRules, hasValidVoltageConstraints, validateProjectDatasheetProfile,
} from './profileValidation.ts';
export {
  loadProjectDatasheetProfiles, loadProjectDatasheetProfilesWithTrust,
  loadProjectDatasheetProfilesWithWarnings, matchDatasheetProfile,
} from './profileLoader.ts';
export { classifyComponentDatasheetCoverage } from './coveragePolicy.ts';
export { runCrossDatasheetChecks } from './ruleExecutor.ts';
export { auditBuiltinProfileEvidence } from './evidenceAudit.ts';
export { analyzeOrderingSuffix, canReuseFactsAcrossSuffix, canonicalizeManufacturer, resolveOpenDeviceIdentity } from './deviceIdentity.ts';
export { classifyDeviceCapabilities } from './deviceModels.ts';
export { evaluateDeclarativeConstraints, validateDeclarativeConstraint } from './declarativeConstraints.ts';
export {
  clearDynamicKnowledgeCache, getVerifiedDynamicProfiles, listDynamicKnowledgeEntries,
  lookupDynamicKnowledgeEntry, markDynamicKnowledgeForRevalidation, upsertDynamicKnowledgeEntry,
} from './dynamicCache.ts';
export { runAdaptiveAudit } from './dynamicPipeline.ts';
