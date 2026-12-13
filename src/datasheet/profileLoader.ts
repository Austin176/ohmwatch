// SPDX-License-Identifier: AGPL-3.0-only
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectComponent } from '../collector/lcedaCollector.ts';
import { computeDatasheetProfileHash, verifyDatasheetProfileApproval, type WorkflowStore } from '../security/approval.ts';
import { BUILTIN_DATASHEET_PROFILES } from './builtinProfiles.ts';
import { validateProjectDatasheetProfile } from './profileValidation.ts';
import type {
  DatasheetConstraintProfile,
  EvaluatedDatasheetProfile,
  LoadProjectDatasheetProfilesWithTrustResult,
  RejectedProjectDatasheetProfile,
} from './types.ts';

let cachedBuiltinEvaluated: EvaluatedDatasheetProfile[] | null = null;
function getBuiltinEvaluatedProfiles(): EvaluatedDatasheetProfile[] {
  return (cachedBuiltinEvaluated ??= BUILTIN_DATASHEET_PROFILES.map((profile) => ({
    profile,
    source: 'builtin_profile',
    trustLevel: 'BUILTIN_VERIFIED',
    profileSha256: computeDatasheetProfileHash(profile),
    trustReason: 'BUILTIN_VERIFIED',
  })));
}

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
  const dsDir = options?.projectRootDir ? join(options.projectRootDir, 'datasheets') : '';

  if (dsDir && existsSync(dsDir)) {
    for (const fn of readdirSync(dsDir).sort()) {
      if (!fn.toLowerCase().endsWith('.json')) continue;
      try {
        const parsed = JSON.parse(readFileSync(join(dsDir, fn), 'utf-8'));
        const items = Array.isArray(parsed) ? parsed : [parsed];
        items.forEach((item, idx) => {
          const checked = validateProjectDatasheetProfile(item);
          if (!checked.ok) {
            const rawId = item && typeof item === 'object' && typeof (item as Record<string, unknown>).profileId === 'string'
              ? String((item as Record<string, unknown>).profileId) : undefined;
            warnings.push(`${fn}[${idx}]: rejected invalid datasheet profile (${checked.reason})`);
            rejectedProfiles.push({ fileName: fn, index: idx, ...(rawId ? { profileId: rawId } : {}), reason: checked.reason });
            return;
          }
          const profileSha256 = computeDatasheetProfileHash(checked.profile);
          const verification = options?.store
            ? verifyDatasheetProfileApproval(options.store, {
                projectPath: options.projectRootDir!,
                projectId: options.projectId,
                allowedRoots: options.allowedRoots,
                enforceAllowedRoots: options.enforceAllowedRoots,
                profileId: checked.profile.profileId,
                profileSha256,
                now: options.now,
              })
            : null;
          if (verification?.approved && verification.approval) {
            approvedProject.push({
              profile: checked.profile, source: 'project_datasheet_json', trustLevel: 'PROJECT_APPROVED',
              profileSha256, approvalId: verification.approval.approvalId, trustReason: verification.reason, fileName: fn,
            });
          } else {
            unverifiedProject.push({
              profile: checked.profile, source: 'project_datasheet_json', trustLevel: 'PROJECT_UNVERIFIED',
              profileSha256, trustReason: verification ? verification.reason : 'NO_APPROVAL_STORE', fileName: fn,
            });
          }
        });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        warnings.push(`${fn}: ${reason}`);
        rejectedProfiles.push({ fileName: fn, index: 0, reason });
      }
    }
  }

  // Trust-priority order: PROJECT_APPROVED > BUILTIN_VERIFIED > PROJECT_UNVERIFIED
  const evaluatedProfiles = [...approvedProject, ...getBuiltinEvaluatedProfiles(), ...unverifiedProject];
  return {
    evaluatedProfiles,
    profiles: evaluatedProfiles.map((e) => e.profile),
    trustedProfiles: [...approvedProject.map((e) => e.profile), ...BUILTIN_DATASHEET_PROFILES],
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

const profileRegexCache = new WeakMap<DatasheetConstraintProfile, { source: string; regex: RegExp }>();
function getProfilePartNumberRegex(profile: DatasheetConstraintProfile): RegExp {
  const source = profile.partNumberRegex;
  const cached = profileRegexCache.get(profile);
  if (cached?.source === source) return cached.regex;
  const regex = new RegExp(source, 'i');
  profileRegexCache.set(profile, { source, regex });
  return regex;
}

const profileMatchCache = new WeakMap<
  DatasheetConstraintProfile[],
  { len: number; first?: DatasheetConstraintProfile; last?: DatasheetConstraintProfile; byKey: Map<string, DatasheetConstraintProfile | null> }
>();

export function matchDatasheetProfile(
  comp: ProjectComponent,
  profiles: DatasheetConstraintProfile[] = BUILTIN_DATASHEET_PROFILES,
): DatasheetConstraintProfile | undefined {
  let cache = profileMatchCache.get(profiles);
  const first = profiles[0];
  const last = profiles[profiles.length - 1];
  if (!cache || cache.len !== profiles.length || cache.first !== first || cache.last !== last) {
    cache = { len: profiles.length, first, last, byKey: new Map() };
    profileMatchCache.set(profiles, cache);
  }
  const key = `${comp.lcscId ?? ''}\0${comp.partNumber}\0${comp.displayName}`;
  const hit = cache.byKey.get(key);
  if (hit !== undefined) return hit ?? undefined;

  // P3-34: Do not match bare-IC profiles against assembled breakout modules unless profileId ends with '-MOD'.
  const isModuleText = /[-_ ]module\b|模块/i.test(`${comp.partNumber} ${comp.displayName}`);
  const found = profiles.find((p) => {
    if (isModuleText && !p.profileId.endsWith('-MOD')) return false;
    if (comp.lcscId && p.lcscIds?.includes(comp.lcscId)) return true;
    return getProfilePartNumberRegex(p).test(comp.partNumber);
  });
  cache.byKey.set(key, found ?? null);
  return found;
}
