// SPDX-License-Identifier: AGPL-3.0-only
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as specsFacade from '../src/datasheet/specs.ts';
import * as typesMod from '../src/datasheet/types.ts';
import * as builtinMod from '../src/datasheet/builtinProfiles.ts';
import * as validationMod from '../src/datasheet/profileValidation.ts';
import * as loaderMod from '../src/datasheet/profileLoader.ts';
import * as coverageMod from '../src/datasheet/coveragePolicy.ts';
import * as executorMod from '../src/datasheet/ruleExecutor.ts';

test('datasheet specs.ts facade re-exports identical runtime symbols from focused submodules', () => {
  assert.strictEqual(specsFacade.BUILTIN_DATASHEET_PROFILES, builtinMod.BUILTIN_DATASHEET_PROFILES);
  assert.strictEqual(
    specsFacade.DATASHEET_COVERAGE_POLICY_VERSION,
    typesMod.DATASHEET_COVERAGE_POLICY_VERSION,
  );
  assert.strictEqual(
    specsFacade.DATASHEET_TRUST_MODEL_VERSION,
    typesMod.DATASHEET_TRUST_MODEL_VERSION,
  );
  assert.strictEqual(specsFacade.hasValidVoltageConstraints, validationMod.hasValidVoltageConstraints);
  assert.strictEqual(specsFacade.hasValidEpConnection, validationMod.hasValidEpConnection);
  assert.strictEqual(specsFacade.hasValidPinRules, validationMod.hasValidPinRules);
  assert.strictEqual(specsFacade.hasValidLinearRegulator, validationMod.hasValidLinearRegulator);
  assert.strictEqual(
    specsFacade.hasValidCapacitorRatedVoltage,
    validationMod.hasValidCapacitorRatedVoltage,
  );
  assert.strictEqual(specsFacade.getProfileCoveredRules, validationMod.getProfileCoveredRules);
  assert.strictEqual(
    specsFacade.validateProjectDatasheetProfile,
    validationMod.validateProjectDatasheetProfile,
  );
  assert.strictEqual(
    specsFacade.loadProjectDatasheetProfilesWithTrust,
    loaderMod.loadProjectDatasheetProfilesWithTrust,
  );
  assert.strictEqual(
    specsFacade.loadProjectDatasheetProfilesWithWarnings,
    loaderMod.loadProjectDatasheetProfilesWithWarnings,
  );
  assert.strictEqual(
    specsFacade.loadProjectDatasheetProfiles,
    loaderMod.loadProjectDatasheetProfiles,
  );
  assert.strictEqual(specsFacade.matchDatasheetProfile, loaderMod.matchDatasheetProfile);
  assert.strictEqual(
    specsFacade.classifyComponentDatasheetCoverage,
    coverageMod.classifyComponentDatasheetCoverage,
  );
  assert.strictEqual(specsFacade.runCrossDatasheetChecks, executorMod.runCrossDatasheetChecks);
});

test('datasheet submodules remain acyclic and never back-import specs.ts facade', () => {
  const submodules = [
    'types.ts',
    'builtinProfiles.ts',
    'profileValidation.ts',
    'profileLoader.ts',
    'coveragePolicy.ts',
    'ruleExecutor.ts',
    'draftValidator.ts',
  ];
  const dsDir = join(process.cwd(), 'src', 'datasheet');
  for (const file of submodules) {
    const content = readFileSync(join(dsDir, file), 'utf-8');
    assert.doesNotMatch(
      content,
      /from\s+['"]\.\/specs\.ts['"]/,
      `Submodule src/datasheet/${file} must import focused submodules instead of ./specs.ts`,
    );
  }
});

test('all BUILTIN_DATASHEET_PROFILES pass validateProjectDatasheetProfile with unique profileIds', () => {
  const seenIds = new Set<string>();
  for (const profile of builtinMod.BUILTIN_DATASHEET_PROFILES) {
    assert.ok(
      !seenIds.has(profile.profileId),
      `Duplicate builtin profileId detected: ${profile.profileId}`,
    );
    seenIds.add(profile.profileId);

    const checked = validationMod.validateProjectDatasheetProfile(profile);
    assert.equal(
      checked.ok,
      true,
      `Builtin profile ${profile.profileId} failed validation: ${checked.ok ? '' : checked.reason}`,
    );
    assert.ok(
      validationMod.getProfileCoveredRules(profile).length > 0,
      `Builtin profile ${profile.profileId} must cover at least one structured rule`,
    );
  }
});
