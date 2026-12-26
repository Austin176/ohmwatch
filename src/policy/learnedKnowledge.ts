// SPDX-License-Identifier: AGPL-3.0-only
import { atomicWriteJson, withFileLock } from '../security/stateFiles.ts';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, posix, resolve, win32 } from 'node:path';
import { validateBoardPolicy, type BoardPolicy } from './boardPolicy.ts';

export type ExemptPartCategory = 'connector' | 'passive' | 'mechanical' | 'module';
export interface ExemptPartEntry { partNumber: string; category: ExemptPartCategory; note?: string; addedAt: string; }

export type CanonicalFeedbackKind =
  | 'false_positive' | 'false_negative' | 'unsupported_component' | 'missing_datasheet'
  | 'wrong_device_identity' | 'wrong_datasheet_param' | 'unsupported_constraint' | 'unsupported_topology'
  | 'incorrect_evidence' | 'incorrect_autofix' | 'crash' | 'feature_request';
export type LegacyFeedbackKind = 'wrong_diagnosis' | 'missed_bug' | 'rule_idea';
export type UserFeedbackKind = CanonicalFeedbackKind | LegacyFeedbackKind;

export type FeedbackRootCause =
  | 'device_identity_error' | 'datasheet_param_error' | 'netlist_parse_error' | 'topology_recognition_error'
  | 'rule_applicability_error' | 'calculation_error' | 'missing_valid_exception' | 'missing_user_operating_condition'
  | 'severity_mismatch' | 'autofix_error' | 'out_of_tool_scope';

const CANONICAL_KINDS: readonly CanonicalFeedbackKind[] = [
  'false_positive', 'false_negative', 'unsupported_component', 'missing_datasheet', 'wrong_device_identity',
  'wrong_datasheet_param', 'unsupported_constraint', 'unsupported_topology', 'incorrect_evidence',
  'incorrect_autofix', 'crash', 'feature_request',
];
const CANONICAL_KIND_SET = new Set<string>(CANONICAL_KINDS);
export const ALL_USER_FEEDBACK_KINDS: readonly UserFeedbackKind[] = [...CANONICAL_KINDS, 'wrong_diagnosis', 'missed_bug', 'rule_idea'];

export const normalizeFeedbackKind = (kind: string): CanonicalFeedbackKind =>
  CANONICAL_KIND_SET.has(kind) ? (kind as CanonicalFeedbackKind) : kind === 'missed_bug' ? 'false_negative' : kind === 'rule_idea' ? 'feature_request' : 'incorrect_evidence';

const portableBasename = (v: string) => posix.basename(win32.basename(v));

export function sanitizeFeedbackText(raw: string): string {
  return raw
    .replace(/[A-Za-z]:\\(?:[^\s"'`<>|*?]+\\)+[^\s"'`<>|*?]+/g, '<REDACTED_WIN_PATH>')
    .replace(/(?:^|(?<=[\s"'`(]))\/(?:Users|home|root|var|tmp|etc|opt|mnt)\/[^\s"'`<>)]+/g, '<REDACTED_POSIX_PATH>')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{16,})\b/g, '<REDACTED_TOKEN>')
    .replace(/\bBearer\s+[A-Za-z0-9._-]{12,}\b/gi, 'Bearer <REDACTED_TOKEN>')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '<REDACTED_EMAIL>');
}

export function computeIssueFingerprint(input: { kind: UserFeedbackKind | string; ruleId?: string; partNumbers?: string[]; pinNames?: string[] }): string {
  const norm = (arr?: string[]) => Array.from(new Set((arr ?? []).map((s) => s.trim().toUpperCase()).filter(Boolean))).sort().join(',');
  const payload = `${normalizeFeedbackKind(input.kind)}|${(input.ruleId ?? '').trim().toUpperCase()}|${norm(input.partNumbers)}|${norm(input.pinNames)}`;
  return `iss_${createHash('sha256').update(payload, 'utf-8').digest('hex').slice(0, 12)}`;
}

export interface UserFeedbackEntry {
  id: string; kind: UserFeedbackKind; createdAt: string; ohmwatchVersion?: string; ruleId?: string;
  ruleVersion?: string; findingFingerprint?: string; issueFingerprint?: string; boardHint?: string;
  partNumbers?: string[]; footprints?: string[]; pinNames?: string[]; packages?: string[];
  toolClaimed?: string; inputFacts?: Record<string, unknown>; expectedResult?: string; actualIssue: string;
  resolutionOrEvidence?: string; minimalTopology?: string; hardwareFailureNote?: string; triageRootCause?: FeedbackRootCause;
}
export interface GlobalLearnedPreferences { hideSmtExtendedByDefault?: boolean; hideLowCoverageNotices?: boolean; }
export interface LearnedKnowledgeStore { version: 1; exemptParts: ExemptPartEntry[]; globalPreferences: GlobalLearnedPreferences; feedbackEntries?: UserFeedbackEntry[]; }
export interface SanitizedContributionProfile { profile: Record<string, unknown>; lcscId?: string; sourceType?: string; documentName?: string; addedAt?: string; }
export interface SanitizedContributionBundle {
  schemaVersion: 'ohmwatch-contribution-v1'; generatedAt: string; privacyGuarantee: string;
  profiles: SanitizedContributionProfile[]; exemptParts: ExemptPartEntry[]; feedbacks: UserFeedbackEntry[];
}
export interface MinimalDeviceKnowledgeContribution {
  schemaVersion: 'ohmwatch-device-knowledge-contribution-v1'; generatedAt: string; requiresHumanReviewBeforeMerge: true; privacyGuarantee: string;
  deviceIdentity: { manufacturer?: string; fullMpn: string; packageName?: string; lcscId?: string };
  documentProvenance: { source: string; sourceUrl?: string; documentSha256: string; datasheetRevision?: string };
  structuredFacts: Array<{ factKey: string; value: unknown; unit?: string; parameterType: string; sectionRef: string; sourceQuote: string; verificationStatus: string }>;
}

const VALID_EXEMPT_CATS = new Set<ExemptPartCategory>(['connector', 'passive', 'mechanical', 'module']);
const resolveHome = (baseDir?: string) => (baseDir ? resolve(baseDir) : join(homedir(), '.ohmwatch'));
const getKnowledgePath = (baseDir?: string) => join(resolveHome(baseDir), 'learned-knowledge.json');
const getPolicyDir = (baseDir?: string) => join(resolveHome(baseDir), 'project-policies');

export const getProjectPolicyFilePath = (projectPath: string, baseDir?: string): string =>
  join(getPolicyDir(baseDir), `${createHash('sha256').update(resolve(projectPath).toLowerCase()).digest('hex').slice(0, 32)}.json`);

const optTrim = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const optStrArr = (v: unknown, dedupe = false): string[] | undefined => {
  if (!Array.isArray(v)) return undefined;
  const arr = v.filter((s): s is string => typeof s === 'string' && Boolean(s.trim())).map((s) => s.trim());
  const out = dedupe ? Array.from(new Set(arr)) : arr;
  return out.length ? out : undefined;
};

function normalizeFeedbackFields(
  x: Partial<UserFeedbackEntry>,
  d: { id: string; kind: UserFeedbackKind; createdAt: string; actualIssue: string; ohmwatchVersion?: string; dedupeLists?: boolean },
): UserFeedbackEntry {
  const partNumbers = optStrArr(x.partNumbers, d.dedupeLists), footprints = optStrArr(x.footprints, d.dedupeLists), pinNames = optStrArr(x.pinNames, d.dedupeLists);
  const ruleId = optTrim(x.ruleId), ver = optTrim(x.ohmwatchVersion) ?? d.ohmwatchVersion, bh = optTrim(x.boardHint);
  const out: Record<string, unknown> = {
    id: d.id, kind: d.kind, createdAt: d.createdAt,
    ...(ver ? { ohmwatchVersion: ver } : {}), ...(bh ? { boardHint: portableBasename(bh) } : {}), ...(ruleId ? { ruleId } : {}),
  };
  for (const k of ['ruleVersion', 'findingFingerprint'] as const) { const v = optTrim(x[k]); if (v) out[k] = v; }
  out.issueFingerprint = optTrim(x.issueFingerprint) ?? computeIssueFingerprint({ kind: d.kind, ruleId, partNumbers, pinNames });
  if (partNumbers) out.partNumbers = partNumbers;
  if (footprints) out.footprints = footprints;
  if (pinNames) out.pinNames = pinNames;
  for (const k of ['toolClaimed', 'expectedResult'] as const) { const v = optTrim(x[k]); if (v) out[k] = sanitizeFeedbackText(v); }
  out.actualIssue = d.actualIssue;
  for (const k of ['resolutionOrEvidence', 'minimalTopology', 'hardwareFailureNote'] as const) { const v = optTrim(x[k]); if (v) out[k] = sanitizeFeedbackText(v); }
  const rc = optTrim(x.triageRootCause);
  if (rc) out.triageRootCause = rc as FeedbackRootCause;
  return out as unknown as UserFeedbackEntry;
}

export function loadLearnedKnowledge(baseDir?: string): LearnedKnowledgeStore {
  const filePath = getKnowledgePath(baseDir);
  if (!existsSync(filePath)) return { version: 1, exemptParts: [], globalPreferences: {} };
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as Partial<LearnedKnowledgeStore>;
    const exemptParts: ExemptPartEntry[] = Array.isArray(raw.exemptParts)
      ? raw.exemptParts.filter((x): x is ExemptPartEntry => Boolean(x && typeof x.partNumber === 'string' && x.partNumber.trim())).map((x) => ({
          partNumber: x.partNumber.trim(), category: VALID_EXEMPT_CATS.has(x.category) ? x.category : 'connector',
          ...(optTrim(x.note) ? { note: optTrim(x.note) } : {}), addedAt: typeof x.addedAt === 'string' ? x.addedAt : '',
        })) : [];
    const gp = raw.globalPreferences && typeof raw.globalPreferences === 'object' ? raw.globalPreferences : {};
    const feedbackEntries: UserFeedbackEntry[] = Array.isArray(raw.feedbackEntries)
      ? raw.feedbackEntries.filter((x): x is UserFeedbackEntry => Boolean(x && typeof x.id === 'string' && typeof x.actualIssue === 'string' && x.actualIssue.trim())).map((x) => {
          const kind: UserFeedbackKind = ALL_USER_FEEDBACK_KINDS.includes(x.kind as UserFeedbackKind) ? x.kind : 'wrong_diagnosis';
          return normalizeFeedbackFields(x, { id: x.id, kind, createdAt: typeof x.createdAt === 'string' ? x.createdAt : '', actualIssue: sanitizeFeedbackText(x.actualIssue.trim()) });
        }) : [];
    return {
      version: 1, exemptParts,
      globalPreferences: {
        ...(typeof gp.hideSmtExtendedByDefault === 'boolean' ? { hideSmtExtendedByDefault: gp.hideSmtExtendedByDefault } : {}),
        ...(typeof gp.hideLowCoverageNotices === 'boolean' ? { hideLowCoverageNotices: gp.hideLowCoverageNotices } : {}),
      },
      ...(feedbackEntries.length ? { feedbackEntries } : {}),
    };
  } catch { return { version: 1, exemptParts: [], globalPreferences: {} }; }
}

function updateStore(baseDir: string | undefined, fn: (cur: LearnedKnowledgeStore) => LearnedKnowledgeStore): LearnedKnowledgeStore {
  return withFileLock(getKnowledgePath(baseDir) + '.lock', () => {
    const next = fn(loadLearnedKnowledge(baseDir));
    mkdirSync(resolveHome(baseDir), { recursive: true });
    atomicWriteJson(getKnowledgePath(baseDir), next);
    return next;
  });
}

export function addExemptPart(entry: { partNumber: string; category?: ExemptPartCategory; note?: string }, baseDir?: string): LearnedKnowledgeStore {
  const cleanPn = entry.partNumber.trim();
  if (!cleanPn) throw new Error('partNumber 不能为空');
  return updateStore(baseDir, (cur) => ({
    version: 1,
    exemptParts: [
      ...cur.exemptParts.filter((x) => x.partNumber.toUpperCase() !== cleanPn.toUpperCase()),
      { partNumber: cleanPn, category: entry.category ?? 'connector', ...(entry.note?.trim() ? { note: entry.note.trim() } : {}), addedAt: new Date().toISOString() },
    ],
    globalPreferences: cur.globalPreferences, ...(cur.feedbackEntries?.length ? { feedbackEntries: cur.feedbackEntries } : {}),
  }));
}

export function removeExemptPart(partNumber: string, baseDir?: string): LearnedKnowledgeStore {
  const upper = partNumber.trim().toUpperCase();
  return updateStore(baseDir, (cur) => ({
    version: 1, exemptParts: cur.exemptParts.filter((x) => x.partNumber.toUpperCase() !== upper),
    globalPreferences: cur.globalPreferences, ...(cur.feedbackEntries?.length ? { feedbackEntries: cur.feedbackEntries } : {}),
  }));
}

export function updateGlobalPreferences(prefs: GlobalLearnedPreferences, baseDir?: string): LearnedKnowledgeStore {
  return updateStore(baseDir, (cur) => ({
    version: 1, exemptParts: cur.exemptParts, globalPreferences: { ...cur.globalPreferences, ...prefs },
    ...(cur.feedbackEntries?.length ? { feedbackEntries: cur.feedbackEntries } : {}),
  }));
}

export function addFeedbackEntry(
  input: Omit<UserFeedbackEntry, 'id' | 'createdAt' | 'issueFingerprint' | 'packages' | 'inputFacts'>,
  baseDir?: string,
): { store: LearnedKnowledgeStore; entry: UserFeedbackEntry } {
  const actualIssue = sanitizeFeedbackText(input.actualIssue.trim());
  if (!actualIssue) throw new Error('请填写板子实际问题或改进说明。');
  const entry = normalizeFeedbackFields(input, {
    id: `fb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    kind: input.kind, createdAt: new Date().toISOString(), actualIssue, ohmwatchVersion: '1.2.0', dedupeLists: true,
  });
  const store = updateStore(baseDir, (cur) => ({ version: 1, exemptParts: cur.exemptParts, globalPreferences: cur.globalPreferences, feedbackEntries: [...(cur.feedbackEntries ?? []), entry] }));
  return { store, entry };
}

export function removeFeedbackEntry(id: string, baseDir?: string): LearnedKnowledgeStore {
  return updateStore(baseDir, (cur) => {
    const rem = (cur.feedbackEntries ?? []).filter((x) => x.id !== id.trim());
    return { version: 1, exemptParts: cur.exemptParts, globalPreferences: cur.globalPreferences, ...(rem.length ? { feedbackEntries: rem } : {}) };
  });
}

export function buildContributionBundle(options: { profiles?: SanitizedContributionProfile[]; exemptParts?: ExemptPartEntry[]; feedbacks?: UserFeedbackEntry[] }): SanitizedContributionBundle {
  return {
    schemaVersion: 'ohmwatch-contribution-v1', generatedAt: new Date().toISOString(),
    privacyGuarantee: 'Contains only chip constraint metadata, non-IC exemptions, and anonymized rule feedback. Zero full schematic netlists or local filesystem paths.',
    profiles: (options.profiles ?? []).map((p) => ({
      profile: p.profile, ...(p.lcscId ? { lcscId: p.lcscId } : {}), ...(p.sourceType ? { sourceType: p.sourceType } : {}),
      ...(p.documentName ? { documentName: portableBasename(p.documentName) } : {}), ...(p.addedAt ? { addedAt: p.addedAt } : {}),
    })),
    exemptParts: options.exemptParts ?? [],
    feedbacks: (options.feedbacks ?? []).map((f) => ({ ...f, ...(f.boardHint ? { boardHint: portableBasename(f.boardHint) } : {}) })),
  };
}

const KIND_LABELS: Record<UserFeedbackKind, string> = {
  false_positive: '误报反馈（False Positive）', false_negative: '漏报补充（False Negative）',
  unsupported_component: '未知/不支持器件（Unsupported Component）', missing_datasheet: '无法获取原厂资料（Missing Datasheet）',
  wrong_device_identity: '器件身份识别错误（Wrong Device Identity）', wrong_datasheet_param: '原厂参数错误（Wrong Datasheet Parameter）',
  unsupported_constraint: '不支持的器件约束（Unsupported Constraint）', unsupported_topology: '不支持电路拓扑（Unsupported Topology）',
  incorrect_evidence: '证据或依据错误（Incorrect Evidence）', incorrect_autofix: '自动修复错误（Incorrect Autofix）',
  crash: '运行异常（Crash）', feature_request: '新规则 / 功能需求（Feature Request）',
  wrong_diagnosis: '告警与实际问题不符（纠偏）', missed_bug: '漏报补充（实际有错未检出）', rule_idea: '新规则 / 通用识别建议',
};

export function renderContributionMarkdown(bundle: SanitizedContributionBundle): string {
  const lines = [
    `## OhmWatch 社区脱敏贡献包 (${bundle.schemaVersion})`,
    `- 生成时间：${bundle.generatedAt}`,
    `- 内容统计：新芯片档案 ${bundle.profiles.length} 项 | 非 IC 豁免 ${bundle.exemptParts.length} 项 | 错漏反馈 ${bundle.feedbacks.length} 条`,
    '- 公开可见性说明：提交至 GitHub Issue 后将公开可见；本负载仅包含脱敏后的规则反馈与器件元数据，不含完整 PCB/原理图网表、本地路径或密钥。', '',
  ];
  if (bundle.feedbacks.length) {
    lines.push('### 错漏与偏差反馈');
    for (const f of bundle.feedbacks) {
      lines.push(`- **[${KIND_LABELS[f.kind] || f.kind}]**${f.ruleId ? ` \`${f.ruleId}\`` : ''}${f.partNumbers?.length ? ` · 器件: ${f.partNumbers.join(', ')}` : ''}${f.issueFingerprint ? ` · 指纹 \`${f.issueFingerprint}\`` : ''}`);
      if (f.toolClaimed) lines.push(`  - 工具原提示：${sanitizeFeedbackText(f.toolClaimed)}`);
      if (f.expectedResult) lines.push(`  - 预期结果：${sanitizeFeedbackText(f.expectedResult)}`);
      lines.push(`  - 实际情况：${sanitizeFeedbackText(f.actualIssue)}`);
      if (f.resolutionOrEvidence) lines.push(`  - 验证/改法依据：${sanitizeFeedbackText(f.resolutionOrEvidence)}`);
    }
    lines.push('');
  }
  if (bundle.exemptParts.length) lines.push('### 非 IC / 免手册器件补充', ...bundle.exemptParts.map((e) => `- \`${e.partNumber}\` (${e.category})${e.note ? ` — ${e.note}` : ''}`), '');
  if (bundle.profiles.length) lines.push('### 新增芯片约束档案', ...bundle.profiles.map((p) => `- \`${typeof p.profile.profileId === 'string' ? p.profile.profileId : 'unknown'}\`${p.lcscId ? ` (${p.lcscId})` : ''}${p.documentName ? ` — 来源: ${p.documentName}` : ''}`), '');
  lines.push('<details><summary>脱敏 JSON 贡献载荷（点击展开）</summary>', '', '```json', JSON.stringify(bundle, null, 2), '```', '</details>');
  return lines.join('\n');
}

/** Builds a minimal, sanitized public device-knowledge contribution package (requires explicitUserAuthorization). */
export function buildMinimalDeviceKnowledgeContribution(params: {
  explicitUserAuthorization: boolean; manufacturer?: string; fullMpn: string; packageName?: string; lcscId?: string;
  source: string; sourceUrl?: string; documentSha256: string; datasheetRevision?: string;
  facts: MinimalDeviceKnowledgeContribution['structuredFacts'];
}): MinimalDeviceKnowledgeContribution {
  if (!params.explicitUserAuthorization) throw new Error('AUTHORIZATION_REQUIRED: 生成公开器件知识贡献包必须获得用户明确授权（explicitUserAuthorization: true）。');
  const safeUrl = params.sourceUrl && /^https?:\/\//i.test(params.sourceUrl) ? params.sourceUrl.trim() : undefined;
  return {
    schemaVersion: 'ohmwatch-device-knowledge-contribution-v1', generatedAt: new Date().toISOString(), requiresHumanReviewBeforeMerge: true,
    privacyGuarantee: 'Contains ONLY public device identity, official document hash/URL, and structured datasheet facts. Zero PCB, schematic, BOM, or local paths.',
    deviceIdentity: {
      ...(params.manufacturer ? { manufacturer: sanitizeFeedbackText(params.manufacturer) } : {}), fullMpn: sanitizeFeedbackText(params.fullMpn.trim()),
      ...(params.packageName ? { packageName: sanitizeFeedbackText(params.packageName) } : {}), ...(params.lcscId ? { lcscId: params.lcscId.trim().toUpperCase() } : {}),
    },
    documentProvenance: { source: params.source, ...(safeUrl ? { sourceUrl: safeUrl } : {}), documentSha256: params.documentSha256, ...(params.datasheetRevision ? { datasheetRevision: sanitizeFeedbackText(params.datasheetRevision) } : {}) },
    structuredFacts: params.facts.map((f) => ({ factKey: f.factKey, value: f.value, ...(f.unit ? { unit: f.unit } : {}), parameterType: f.parameterType, sectionRef: sanitizeFeedbackText(f.sectionRef), sourceQuote: sanitizeFeedbackText(f.sourceQuote), verificationStatus: f.verificationStatus })),
  };
}

export const getExemptPartSet = (baseDir?: string): Set<string> => new Set(loadLearnedKnowledge(baseDir).exemptParts.map((x) => x.partNumber.trim().toUpperCase()));

export function loadProjectPersistedPolicy(projectPath: string, baseDir?: string): BoardPolicy | null {
  if (!projectPath.trim()) return null;
  const filePath = getProjectPolicyFilePath(projectPath, baseDir);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as Record<string, unknown>;
    const checked = validateBoardPolicy(parsed && typeof parsed.policy === 'object' && parsed.policy !== null ? parsed.policy : parsed);
    return checked.ok && checked.policy ? checked.policy : null;
  } catch { return null; }
}

export function saveProjectPersistedPolicy(projectPath: string, policy: unknown, baseDir?: string): { policyPath: string; policy: BoardPolicy } {
  const checked = validateBoardPolicy(policy);
  if (!checked.ok || !checked.policy) throw new Error(`策略校验失败：${checked.errors.join('；')}`);
  mkdirSync(getPolicyDir(baseDir), { recursive: true });
  const policyPath = getProjectPolicyFilePath(projectPath, baseDir);
  atomicWriteJson(policyPath, { version: 1, projectPath: resolve(projectPath), savedAt: new Date().toISOString(), policy: checked.policy });
  return { policyPath, policy: checked.policy };
}
