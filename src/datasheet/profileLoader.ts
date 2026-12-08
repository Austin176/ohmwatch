// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectComponent } from '../collector/lcedaCollector.ts';
import {
  computeDatasheetProfileHash,
  verifyDatasheetProfileApproval,
  type WorkflowStore,
} from '../security/approval.ts';
import { BUILTIN_DATASHEET_PROFILES } from './builtinProfiles.ts';
import { validateProjectDatasheetProfile } from './profileValidation.ts';
import type {
  DatasheetConstraintProfile,
  EvaluatedDatasheetProfile,
  LoadProjectDatasheetProfilesWithTrustResult,
  RejectedProjectDatasheetProfile,
} from './types.ts';

export function loadProjectDatasheetProfilesWithTrust(options?: {
  projectRootDir?: string;
  projectId?: string;
  store?: WorkflowStore;
  allowedRoots?: string[];
  enforceAllowedRoots?: boolean;
  now?: Date;
}): LoadProjectDatasheetProfilesWithTrustResult {
  const approvedProject: EvaluatedDatasheetProfile[] = [];
  const unverifiedProject: EvaluatedDatasheetProfile[] = [];
  const warnings: string[] = [];
  const rejectedProfiles: RejectedProjectDatasheetProfile[] = [];

  if (options?.projectRootDir) {
    const dsDir = join(options.projectRootDir, 'datasheets');
    if (existsSync(dsDir)) {
      for (const fn of readdirSync(dsDir).sort()) {
        if (!fn.toLowerCase().endsWith('.json')) continue;
        try {
          const parsed = JSON.parse(readFileSync(join(dsDir, fn), 'utf-8'));
          const items = Array.isArray(parsed) ? parsed : [parsed];
          items.forEach((item, idx) => {
            const checked = validateProjectDatasheetProfile(item);
            if (!checked.ok) {
              const rawId =
                item && typeof item === 'object' && typeof (item as Record<string, unknown>).profileId === 'string'
                  ? String((item as Record<string, unknown>).profileId)
                  : undefined;
              warnings.push(`${fn}[${idx}]: rejected invalid datasheet profile (${checked.reason})`);
              rejectedProfiles.push({
                fileName: fn,
                index: idx,
                ...(rawId ? { profileId: rawId } : {}),
                reason: checked.reason,
              });
              return;
            }

            const profileSha256 = computeDatasheetProfileHash(checked.profile);
            if (options.store) {
              const verification = verifyDatasheetProfileApproval(options.store, {
                projectPath: options.projectRootDir!,
                projectId: options.projectId,
                allowedRoots: options.allowedRoots,
                enforceAllowedRoots: options.enforceAllowedRoots,
                profileId: checked.profile.profileId,
                profileSha256,
                now: options.now,
              });
              if (verification.approved && verification.approval) {
                approvedProject.push({
                  profile: checked.profile,
                  source: 'project_datasheet_json',
                  trustLevel: 'PROJECT_APPROVED',
                  profileSha256,
                  approvalId: verification.approval.approvalId,
                  trustReason: verification.reason,
                  fileName: fn,
                });
              } else {
                unverifiedProject.push({
                  profile: checked.profile,
                  source: 'project_datasheet_json',
                  trustLevel: 'PROJECT_UNVERIFIED',
                  profileSha256,
                  trustReason: verification.reason,
                  fileName: fn,
                });
              }
            } else {
              unverifiedProject.push({
                profile: checked.profile,
                source: 'project_datasheet_json',
                trustLevel: 'PROJECT_UNVERIFIED',
                profileSha256,
                trustReason: 'NO_APPROVAL_STORE',
                fileName: fn,
              });
            }
          });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          warnings.push(`${fn}: ${reason}`);
          rejectedProfiles.push({
            fileName: fn,
            index: 0,
            reason,
          });
        }
      }
    }
  }

  const builtinEvaluated: EvaluatedDatasheetProfile[] = BUILTIN_DATASHEET_PROFILES.map((profile) => ({
    profile,
    source: 'builtin_profile',
    trustLevel: 'BUILTIN_VERIFIED',
    profileSha256: computeDatasheetProfileHash(profile),
    trustReason: 'BUILTIN_VERIFIED',
  }));

  // Trust-priority order: PROJECT_APPROVED > BUILTIN_VERIFIED > PROJECT_UNVERIFIED
  // Ensures an untrusted project JSON can NEVER shadow a BUILTIN_VERIFIED profile!
  const evaluatedProfiles = [...approvedProject, ...builtinEvaluated, ...unverifiedProject];
  const trustedProfiles = [...approvedProject.map((e) => e.profile), ...BUILTIN_DATASHEET_PROFILES];

  return {
    evaluatedProfiles,
    profiles: evaluatedProfiles.map((e) => e.profile),
    trustedProfiles,
    warnings,
    rejectedProfiles,
    approvedProjectProfileCount: approvedProject.length,
    unverifiedProjectProfileCount: unverifiedProject.length,
    invalidProjectProfileCount: rejectedProfiles.length,
  };
}

export function loadProjectDatasheetProfilesWithWarnings(projectRootDir?: string): {
  profiles: DatasheetConstraintProfile[];
  warnings: string[];
} {
  const loaded = loadProjectDatasheetProfilesWithTrust({ projectRootDir });
  return { profiles: loaded.profiles, warnings: loaded.warnings };
}

export function loadProjectDatasheetProfiles(projectRootDir?: string): DatasheetConstraintProfile[] {
  return loadProjectDatasheetProfilesWithWarnings(projectRootDir).profiles;
}

export function matchDatasheetProfile(
  comp: ProjectComponent,
  profiles: DatasheetConstraintProfile[] = BUILTIN_DATASHEET_PROFILES,
): DatasheetConstraintProfile | undefined {
  // P3-34: Do not match bare-IC datasheet profiles against assembled breakout modules (e.g. TP4056-MODULE)
  if (/[-_ ]module\b|模块/i.test(`${comp.partNumber} ${comp.displayName}`)) {
    return undefined;
  }
  return profiles.find((p) => {
    if (comp.lcscId && p.lcscIds?.includes(comp.lcscId)) return true;
    return new RegExp(p.partNumberRegex, 'i').test(comp.partNumber);
  });
}
