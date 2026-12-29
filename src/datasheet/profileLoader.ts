// SPDX-License-Identifier: AGPL-3.0-only
import { canonicalizeManufacturer, normalizePackageToken, packageTokensIn } from './deviceIdentity.ts';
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

// Legacy project JSON permits family-wide pin selectors, without numeric ratings.
const projectPinSelectors = new WeakSet<DatasheetConstraintProfile>();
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
          const profile = checked.profile;
          if (profile.pinRules?.length && !profile.voltageConstraints && !profile.fbVrefV && !profile.linearRegulator &&
              !profile.digitalPinSpecs && !profile.mosfetModel && !profile.epConnection && !profile.capacitorRatedVoltage) {
            projectPinSelectors.add(profile);
          }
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

export function matchDatasheetProfile(
  comp: ProjectComponent,
  profiles: DatasheetConstraintProfile[] = BUILTIN_DATASHEET_PROFILES,
): DatasheetConstraintProfile | undefined {
  // Cache only expressions by source. Profiles and instance metadata can change in place.
  const mpn = comp.partNumber.trim();
  const id = comp.lcscId?.trim().toUpperCase();
  const isModule = /[-_ ]module\b|模块/i.test(mpn + ' ' + comp.displayName);
  const exact = id ? profiles.filter(p => p.lcscIds?.includes(id)) : [];
  const hasMpn = mpn && !/^(unknown|n\/a|-)$/i.test(mpn);
  const named = hasMpn ? profiles.filter(p => {
    const match = getProfilePartNumberRegex(p).exec(mpn);
    if (!match || match.index !== 0) return false;
    if (!/\d$/.test(match[0]) || !/^\d/.test(mpn.slice(match[0].length))) return true;
    if (projectPinSelectors.has(p)) return true;
    // These built-ins intentionally specify a family or a voltage code, not a full model.
    return (p.partNumberRegex === '^STM32H7' && /^STM32H7\d{2}[A-Z-]/i.test(mpn)) ||
      (p.partNumberRegex === '^STM32G0[345678BC]' && /^STM32G0[345678]\d[A-Z-]/i.test(mpn)) ||
      (p.partNumberRegex === '^XC6206P33' && /^XC6206P332(?:[A-Z-]|$)/i.test(mpn)) ||
      (p.partNumberRegex === '^TLV755' && /^TLV755\d{2}P/i.test(mpn));
  }) : [];
  if (!exact.length && !named.length) return;
  const packages = [comp.footprint, comp.libraryFootprint].flatMap(fp => {
    if (!fp) return [];
    const tokens = packageTokensIn(fp);
    return tokens.length ? tokens : fp === comp.footprint ? [normalizePackageToken(fp)] : [];
  });
  const maker = canonicalizeManufacturer(comp.manufacturer?.replace(/[（(][\u3400-\u9fff]+[）)]$/, ''));
  const candidates = (exact.length ? exact : named).filter(p => {
    if (isModule && !p.profileId.endsWith('-MOD')) return false;
    if (exact.length && hasMpn && !named.includes(p)) return false;
    if (maker && p.manufacturer && maker !== canonicalizeManufacturer(p.manufacturer)) return false;
    const variants = p.packageVariants?.map(normalizePackageToken);
    return !variants?.length || packages.every(pkg => variants.includes(pkg));
  });
  // Preserve approval order within one profile, never break conflicting ID ties by order.
  if (exact.length && new Set(candidates.map(p => p.profileId)).size > 1) return;
  return candidates[0];
}
