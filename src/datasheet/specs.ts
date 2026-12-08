// SPDX-License-Identifier: AGPL-3.0-only
/**
 * Backwards-compatible public facade for the OhmWatch datasheet engine (`src/datasheet/`).
 *
 * Modularized into focused submodules:
 * - `./types.ts`             — shared contracts and policy/trust model versions
 * - `./builtinProfiles.ts`   — verified built-in IC constraint profiles (BUILTIN_VERIFIED)
 * - `./profileValidation.ts` — anti-forgery schema validation and rule-coverage helpers
 * - `./profileLoader.ts`     — trust-bounded project profile loader and part matcher
 * - `./coveragePolicy.ts`    — evidence-based device/rule/trust coverage policy classifier
 * - `./ruleExecutor.ts`      — Layer-1.5 cross-datasheet deterministic rule engine
 */

export { BUILTIN_DATASHEET_PROFILES } from './builtinProfiles.ts';

export {
  DATASHEET_COVERAGE_POLICY_VERSION,
  DATASHEET_TRUST_MODEL_VERSION,
  type ComponentDatasheetCoveragePolicy,
  type DatasheetCapacitorRatedVoltageConstraint,
  type DatasheetConstraintProfile,
  type DatasheetCoverageRequirement,
  type DatasheetProfileTrustLevel,
  type DatasheetVoltageConstraints,
  type EvaluatedDatasheetProfile,
  type LinearRegulatorThermalRule,
  type LoadProjectDatasheetProfilesWithTrustResult,
  type PinDatasheetRule,
  type RejectedProjectDatasheetProfile,
} from './types.ts';

export {
  getProfileCoveredRules,
  hasValidCapacitorRatedVoltage,
  hasValidEpConnection,
  hasValidLinearRegulator,
  hasValidPinRules,
  hasValidVoltageConstraints,
  validateProjectDatasheetProfile,
} from './profileValidation.ts';

export {
  loadProjectDatasheetProfiles,
  loadProjectDatasheetProfilesWithTrust,
  loadProjectDatasheetProfilesWithWarnings,
  matchDatasheetProfile,
} from './profileLoader.ts';

export { classifyComponentDatasheetCoverage } from './coveragePolicy.ts';

export { runCrossDatasheetChecks } from './ruleExecutor.ts';
