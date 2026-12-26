// SPDX-License-Identifier: AGPL-3.0-only
import { isIcOrActive } from '../analyzer/componentClassifiers.ts';
import { runDeterministicAuditWithCoverage } from '../analyzer/rules.ts';
import type { AuditCoverage, AuditFinding, DeterministicAuditOptions } from '../analyzer/types.ts';
import type { ProjectComponent, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { BUILTIN_DATASHEET_PROFILES } from './builtinProfiles.ts';
import type { CliDeviceInfo } from './cliDeviceLookup.ts';
import { buildPdfPageIndex, DATASHEET_EXTRACTOR_VERSION, extractStructuredFactsFromText, stripHtmlToText, type DeviceFactKey, type PdfPageIndex } from './datasheetExtractor.ts';
import { canonicalizeManufacturer, normalizePackageToken, resolveOpenDeviceIdentity, type DeviceIdentityInput, type OpenDeviceIdentity } from './deviceIdentity.ts';
import { classifyDeviceCapabilities, type DeviceCapabilityModel } from './deviceModels.ts';
import { buildDynamicKnowledgeKey, getVerifiedDynamicProfiles, lookupDynamicKnowledgeEntry, markDynamicKnowledgeForRevalidation, upsertDynamicKnowledgeEntry } from './dynamicCache.ts';
import { verifyExtractedDeviceFacts, type FactVerificationReport } from './factVerifier.ts';
import { loadProjectDatasheetProfilesWithTrust, matchDatasheetProfile } from './profileLoader.ts';
import { LcedaCliSourceAdapter, OfficialDatasheetUrlAdapter, sha256Buffer, UserLocalPdfAdapter, type DeviceKnowledgeSourceAdapter, type FetchedDocumentArtifact, type SourceFetchOptions } from './sourceAdapters.ts';
import type { DatasheetConstraintProfile } from './types.ts';

export type ScanMode = 'quick' | 'dynamic' | 'deep';

export interface DynamicDeviceResolutionRecord {
  designator: string; partNumber: string; capabilities: DeviceCapabilityModel[]; identity: OpenDeviceIdentity;
  cacheHit: boolean; documentFetched: boolean; documentSha256?: string; documentSource?: string;
  verification?: { verifiedFactKeys: DeviceFactKey[]; pendingFactCount: number; pendingReasons?: string[]; conflictedFactCount: number; conflicts: string[] };
  compiledProfileId?: string; errataHighlights?: string[]; warnings: string[]; latencyMs: number;
}

export interface DynamicScanOptions extends DeterministicAuditOptions {
  scanMode?: ScanMode; dynamicCacheDir?: string; localDatasheets?: Record<string, string>;
  manualIdentityOverrides?: Record<string, Partial<DeviceIdentityInput>>; sourceOptions?: SourceFetchOptions;
  externalLookupBudgetMs?: number; externalRequestTimeoutMs?: number; maxConcurrentExternalRequests?: number;
  disableBuiltinProfiles?: string[];
  adapters?: { localPdf?: DeviceKnowledgeSourceAdapter; cliLookup?: DeviceKnowledgeSourceAdapter; datasheetUrl?: DeviceKnowledgeSourceAdapter };
}

export interface DynamicScanResult {
  scanMode: ScanMode; findings: AuditFinding[]; coverage: AuditCoverage; resolutions: DynamicDeviceResolutionRecord[];
  cacheHitCount: number; externalQueryCount: number; avgExternalQueryMs: number; externalLookupBudgetMs: number;
  externalLookupElapsedMs: number; externalLookupTimedOutCount: number; externalBudgetExhausted: boolean;
  externalLookupStopped: boolean; maxConcurrentExternalRequests: number; warnings: string[]; deepReviewRecommendations: string[];
}

const clampInt = (v: number | undefined, fb: number, min: number, max: number) =>
  Number.isFinite(v) ? Math.max(min, Math.min(max, Math.floor(v as number))) : fb;

function isCandidate(comp: ProjectComponent): boolean {
  if (comp.addIntoBom === false || !comp.partNumber?.trim()) return false;
  const des = comp.designator.trim();
  return !/^(R|C|L|FB|F|J|P|CN|CON|H|SW|KEY|BTN|LED|Y|X|TP|MH|FID)\d*/i.test(des) &&
    comp.pins.length >= 3 && (isIcOrActive(comp) || /^(Q|M|U|IC|VR)\d*/i.test(des));
}

type Bounded<T> = { status: 'ok'; value: T; elapsedMs: number } | { status: 'timeout' | 'budget_exhausted' | 'stopped' | 'aborted' | 'error'; elapsedMs: number };

/** Unified scan orchestrator for `quick` (offline), `dynamic`, and `deep` modes. */
export async function runAdaptiveAudit(snapshot: ProjectSnapshot, options?: DynamicScanOptions): Promise<DynamicScanResult> {
  const scanMode: ScanMode = options?.scanMode ?? 'quick';
  const warnings: string[] = [], resolutions: DynamicDeviceResolutionRecord[] = [], deepReviewRecommendations: string[] = [];
  const externalLookupBudgetMs = clampInt(options?.externalLookupBudgetMs, 40_000, 50, 120_000);
  const externalRequestTimeoutMs = clampInt(options?.externalRequestTimeoutMs, 10_000, 10, 60_000);
  const maxConcurrentExternalRequests = clampInt(options?.maxConcurrentExternalRequests, 1, 1, 4);
  const deadlineAt = Date.now() + externalLookupBudgetMs;

  let externalBudgetExhausted = false, externalLookupStopped = false, externalLookupTimedOutCount = 0;
  let externalLookupElapsedMs = 0, cacheHitCount = 0, externalQueryCount = 0, activeReqs = 0;
  const waiters: Array<() => void> = [];

  const acquireSlot = async (): Promise<() => void> => {
    if (activeReqs >= maxConcurrentExternalRequests) await new Promise<void>((r) => waiters.push(r));
    activeReqs++;
    let done = false;
    return () => { if (!done) { done = true; activeReqs = Math.max(0, activeReqs - 1); waiters.shift()?.(); } };
  };

  const runExternalLookup = async <T>(op: (srcOpts: SourceFetchOptions) => Promise<T>): Promise<Bounded<T>> => {
    if (options?.signal?.aborted || options?.sourceOptions?.signal?.aborted) return { status: 'aborted', elapsedMs: 0 };
    if (externalLookupStopped) return { status: 'stopped', elapsedMs: 0 };
    if (externalBudgetExhausted || Date.now() >= deadlineAt) { externalBudgetExhausted = true; return { status: 'budget_exhausted', elapsedMs: 0 }; }
    const release = await acquireSlot();
    const remMs = deadlineAt - Date.now();
    if (remMs <= 0) { externalBudgetExhausted = true; release(); return { status: 'budget_exhausted', elapsedMs: 0 }; }

    const cfgTo = options?.sourceOptions?.timeoutMs;
    const timeoutMs = Math.max(1, Math.min(externalRequestTimeoutMs, Number.isFinite(cfgTo) ? Number(cfgTo) : externalRequestTimeoutMs, remMs));
    const ctrl = new AbortController();
    const listeners: Array<[AbortSignal, () => void]> = [];
    for (const sig of [options?.signal, options?.sourceOptions?.signal]) {
      if (!sig) continue;
      if (sig.aborted) { ctrl.abort(sig.reason); break; }
      const fn = () => ctrl.abort(sig.reason);
      sig.addEventListener('abort', fn, { once: true });
      listeners.push([sig, fn]);
    }
    const detach = () => listeners.forEach(([s, fn]) => s.removeEventListener('abort', fn));
    if (ctrl.signal.aborted) { detach(); release(); return { status: 'aborted', elapsedMs: 0 }; }

    const t0 = Date.now();
    externalQueryCount++;
    let timer: ReturnType<typeof setTimeout> | undefined, settled = false, timedOut = false;
    const timeoutP = new Promise<{ kind: 'timeout' }>((res) => { timer = setTimeout(() => { ctrl.abort(new Error('EXTERNAL_LOOKUP_TIMEOUT')); res({ kind: 'timeout' }); }, timeoutMs); });
    const opP = op({ ...options?.sourceOptions, timeoutMs, deadlineAtMs: deadlineAt, maxConcurrentRequests: maxConcurrentExternalRequests, signal: ctrl.signal })
      .then((value) => ({ kind: 'value' as const, value })).catch(() => ({ kind: 'error' as const }))
      .finally(() => { settled = true; if (timedOut) release(); });
    const outcome = await Promise.race([opP, timeoutP]);
    const elapsedMs = Date.now() - t0;
    externalLookupElapsedMs += elapsedMs;
    if (timer) clearTimeout(timer);
    detach();

    if (outcome.kind === 'timeout') {
      timedOut = true; externalLookupTimedOutCount++;
      if (settled) release();
      else { externalLookupStopped = true; warnings.push('外网请求超时后未及时响应取消信号；为遵守并发上限，已停止本次扫描的后续外网请求。'); }
      // A timer capped by the remaining scan budget can fire just before the wall clock ticks.
      if (timeoutMs === remMs || Date.now() >= deadlineAt) externalBudgetExhausted = true;
      return { status: 'timeout', elapsedMs };
    }
    release();
    if (options?.signal?.aborted || options?.sourceOptions?.signal?.aborted) return { status: 'aborted', elapsedMs };
    return outcome.kind === 'error' ? { status: 'error', elapsedMs } : { status: 'ok', value: outcome.value, elapsedMs };
  };

  const disabledSet = new Set((options?.disableBuiltinProfiles ?? []).map((id) => id.trim()));
  const baseExtras = options?.extraTrustedProfiles ?? [];
  const manualFor = (c: ProjectComponent) => options?.manualIdentityOverrides?.[c.designator] ?? options?.manualIdentityOverrides?.[c.partNumber];
  const localFor = (c: ProjectComponent) => manualFor(c)?.localDatasheetPath ?? options?.localDatasheets?.[c.partNumber]
    ?? options?.localDatasheets?.[c.partNumber.trim().toUpperCase()] ?? options?.localDatasheets?.['*'];
  // The shared rules engine matches by MPN or C-code only. Never give it a dynamic profile
  // that would also match another manufacturer's part or a different package on this board.
  const safeForBoard = (profile: DatasheetConstraintProfile) => {
    const targets = snapshot.components.filter(c => matchDatasheetProfile(c, [profile]));
    return targets.length > 0 && targets.every(c =>
      (!profile.exactPartNumbers || profile.exactPartNumbers.some(m => m.toUpperCase() === c.partNumber.trim().toUpperCase())) &&
      (!c.manufacturer || canonicalizeManufacturer(c.manufacturer) === canonicalizeManufacturer(profile.manufacturer)) &&
      (!profile.packageVariants || profile.packageVariants.some(p => normalizePackageToken(p) === normalizePackageToken(c.footprint))) &&
      (scanMode !== 'quick' || !localFor(c)));
  };
  const runEngine = (extraTrustedProfiles: DatasheetConstraintProfile[]) => runDeterministicAuditWithCoverage(snapshot, { ...options, extraTrustedProfiles });

  if (scanMode === 'quick') {
    const cachedDynamicProfiles = getVerifiedDynamicProfiles({ cacheDir: options?.dynamicCacheDir }).filter(safeForBoard);
    const base = runEngine([...baseExtras, ...cachedDynamicProfiles]);
    return {
      scanMode, findings: base.findings, coverage: base.coverage, resolutions, cacheHitCount: cachedDynamicProfiles.length,
      externalQueryCount: 0, avgExternalQueryMs: 0, externalLookupBudgetMs: 0, externalLookupElapsedMs: 0,
      externalLookupTimedOutCount: 0, externalBudgetExhausted: false, externalLookupStopped: false, maxConcurrentExternalRequests: 0,
      warnings, deepReviewRecommendations,
    };
  }

  const loadedProject = loadProjectDatasheetProfilesWithTrust({ projectRootDir: options?.projectRootDir, store: options?.store, allowedRoots: options?.allowedRoots });
  const knownTrusted: DatasheetConstraintProfile[] = [
    ...loadedProject.trustedProfiles.filter((p) => !disabledSet.has(p.profileId)),
    ...BUILTIN_DATASHEET_PROFILES.filter((p) => !disabledSet.has(p.profileId)),
    ...baseExtras,
  ];
  const localPdfAdapter = options?.adapters?.localPdf ?? new UserLocalPdfAdapter();
  const cliAdapter = options?.adapters?.cliLookup ?? new LcedaCliSourceAdapter();
  const urlAdapter = options?.adapters?.datasheetUrl ?? new OfficialDatasheetUrlAdapter();
  const offlineOnly = options?.sourceOptions?.offlineOnly === true;
  const newlyVerifiedProfiles: DatasheetConstraintProfile[] = [];
  const seenQueryKeys = new Map<string, DynamicDeviceResolutionRecord>();
  const pdfIndexes = new Map<string, PdfPageIndex>();

  const onFail = (st: Exclude<Bounded<unknown>['status'], 'ok'>, w: string[], tMsg: string, eMsg: string): boolean => {
    if (st === 'aborted') return true;
    if (st === 'timeout') w.push(tMsg);
    else if (st === 'error') w.push(eMsg);
    else if (st === 'budget_exhausted') externalBudgetExhausted = true;
    else if (st === 'stopped') externalLookupStopped = true;
    return false;
  };

  for (const comp of snapshot.components) {
    if (options?.signal?.aborted) break;
    if (!isCandidate(comp)) continue;
    const manual = manualFor(comp), localPdf = localFor(comp);
    if (!localPdf && matchDatasheetProfile(comp, knownTrusted)) continue;
    const extraInputs: DeviceIdentityInput[] = [];
    if (manual) extraInputs.push({ source: 'user_manual', ...manual });
    if (localPdf) extraInputs.push({ source: 'user_datasheet', fullMpn: comp.partNumber, manufacturer: comp.manufacturer, packageName: comp.footprint, localDatasheetPath: localPdf });
    const requested = resolveOpenDeviceIdentity({ comp, inputs: extraInputs });
    const cacheIdentity = { manufacturer: requested.manufacturer, fullMpn: requested.fullMpn ?? comp.partNumber, packageName: requested.packageName, lcscId: requested.lcscId };
    const dedupeKey = JSON.stringify([buildDynamicKnowledgeKey(cacheIdentity), requested.lcscId, localPdf, manual, requested.conflicts]);
    const prev = seenQueryKeys.get(dedupeKey);
    if (prev) { resolutions.push({ ...prev, designator: comp.designator }); continue; }

    const t0 = Date.now(), compWarnings: string[] = [], capInfo = classifyDeviceCapabilities(comp);
    let doc: FetchedDocumentArtifact | undefined;
    if (localPdf) {
      const localRes = await localPdfAdapter.lookup({ localPdfPath: localPdf, partNumber: requested.fullMpn }, options?.sourceOptions);
      compWarnings.push(...localRes.warnings);
      doc = localRes.document;
      if (doc && (!doc.buffer || sha256Buffer(doc.buffer) !== doc.sha256)) {
        compWarnings.push('DOCUMENT_SHA256_MISMATCH：无法确认本地手册原件，已停止复用缓存，请检查文件。');
        doc = undefined;
      }
    }
    const cacheLookup = (localPdf && !doc) || requested.conflicts.length ? { hit: false } : lookupDynamicKnowledgeEntry({
      ...cacheIdentity, cacheDir: options?.dynamicCacheDir, expectedDocumentSha256: doc?.sha256, expectedExtractorVersion: DATASHEET_EXTRACTOR_VERSION,
    });
    if (cacheLookup.hit && cacheLookup.entry) {
      cacheHitCount++;
      const e = cacheLookup.entry;
      if (e.compiledProfile && (e.trustTier === 'local_dynamic_verified' || e.trustTier === 'builtin_verified')) newlyVerifiedProfiles.push(e.compiledProfile);
      const rec: DynamicDeviceResolutionRecord = {
        designator: comp.designator, partNumber: comp.partNumber, capabilities: capInfo.capabilities,
        identity: resolveOpenDeviceIdentity({ comp, inputs: [...extraInputs, { source: 'cached_identity', lcscId: e.lcscId, manufacturer: e.manufacturer, fullMpn: e.fullMpn, packageName: e.packageName, datasheetUrl: e.sourceUrl }] }),
        cacheHit: true, documentFetched: true, documentSha256: e.documentSha256, documentSource: doc?.localPath ?? e.sourceUrl ?? e.source,
        verification: { verifiedFactKeys: [...new Set(e.verifiedFacts.map((f) => f.factKey))], pendingFactCount: e.pendingFacts.length,
          pendingReasons: [...new Set(e.pendingFacts.flatMap(f => f.verificationReasons))], conflictedFactCount: e.conflicts.length, conflicts: e.conflicts },
        ...(e.compiledProfile ? { compiledProfileId: e.compiledProfile.profileId } : {}), warnings: compWarnings, latencyMs: Date.now() - t0,
      };
      warnings.push(...compWarnings); seenQueryKeys.set(dedupeKey, rec); resolutions.push(rec);
      continue;
    }
    if (cacheLookup.staleReason) compWarnings.push(`本地动态缓存已过期 (${cacheLookup.staleReason})，正在重新获取验证。`);

    let cliCandidates: CliDeviceInfo[] = [];
    if (!localPdf && !offlineOnly && !externalBudgetExhausted && !externalLookupStopped) {
      const cliRes = await runExternalLookup((s) => cliAdapter.lookup({ lcscId: comp.lcscId, manufacturer: comp.manufacturer, partNumber: comp.partNumber }, s));
      if (cliRes.status === 'ok') { cliCandidates = cliRes.value.candidates; compWarnings.push(...cliRes.value.warnings); }
      else if (onFail(cliRes.status, compWarnings, '外网器件身份检索达到单请求超时上限，已跳过该来源。', '外网器件身份检索失败，已跳过该来源。')) break;
    }

    const identity = cliCandidates.length ? resolveOpenDeviceIdentity({ comp, inputs: extraInputs, cliCandidates }) : requested;
    const enrichedCap = classifyDeviceCapabilities(comp, cliCandidates[0]?.description);

    if (!localPdf && identity.datasheetUrl && !offlineOnly && !externalBudgetExhausted && !externalLookupStopped) {
      const urlRes = await runExternalLookup((s) => urlAdapter.lookup({ datasheetUrl: identity.datasheetUrl, partNumber: identity.fullMpn }, s));
      if (urlRes.status === 'ok') { compWarnings.push(...urlRes.value.warnings); doc = urlRes.value.document; }
      else if (onFail(urlRes.status, compWarnings, '原厂 Datasheet 抓取达到单请求超时上限，已保留已获取的其他结果。', '原厂 Datasheet 抓取失败，已跳过该来源。')) break;
    }

    let verification: FactVerificationReport | undefined, errataHighlights: string[] | undefined;
    if (doc) {
      let pdfIndex: PdfPageIndex | undefined;
      if (doc.mimeType === 'application/pdf' && doc.buffer) {
        const digest = sha256Buffer(doc.buffer);
        pdfIndex = pdfIndexes.get(digest) ?? await buildPdfPageIndex(doc.buffer);
        pdfIndexes.set(digest, pdfIndex);
      }
      const text = doc.mimeType === 'text/html' && doc.textContent ? stripHtmlToText(doc.textContent) : (doc.textContent ?? '');
      const extraction = extractStructuredFactsFromText({
        text, pdfIndex, mimeType: doc.mimeType, documentSha256: doc.sha256, source: doc.source, sourceUrl: doc.sourceUrl ?? doc.localPath,
        targetMpn: identity.fullMpn, basePartNumber: identity.basePartNumber, targetManufacturer: identity.manufacturer,
        requestedFactKeys: enrichedCap.requestedFactKeys, includeErrataHighlights: scanMode === 'deep',
      });
      if (extraction.unparsedReasons.document) compWarnings.push(extraction.unparsedReasons.document);
      verification = verifyExtractedDeviceFacts({ identity, extraction, pdfIndex, capabilities: enrichedCap.capabilities });
      if (scanMode === 'deep' && extraction.errataHighlights.length) {
        errataHighlights = extraction.errataHighlights;
        extraction.errataHighlights.slice(0, 3).forEach((hl) => deepReviewRecommendations.push(`${comp.designator} (${identity.fullMpn ?? comp.partNumber}): ${hl}`));
      }
      if (cacheLookup.staleReason === 'DOCUMENT_SHA256_CHANGED' && cacheLookup.entry && !verification.compiledProfile) {
        // Leave the previous file on disk but prevent quick mode from applying it after a failed replacement.
        markDynamicKnowledgeForRevalidation({ cacheDir: options?.dynamicCacheDir, cacheKey: cacheLookup.entry.cacheKey });
      }
      if (identity.fullMpn && !extraction.applicability.isScannedOrEmpty) {
        const trustTier = verification.conflictedFacts.length && !verification.verifiedFacts.length ? 'conflicted'
          : verification.verifiedFacts.length && verification.compiledProfile ? 'local_dynamic_verified' : 'pending_verification';
        const up = upsertDynamicKnowledgeEntry({
          manufacturer: identity.manufacturer, fullMpn: identity.fullMpn, packageName: identity.packageName, lcscId: identity.lcscId,
          datasheetRevision: extraction.applicability.documentRevision, documentSha256: doc.sha256, extractorVersion: extraction.extractorVersion,
          trustTier, applicabilityConditions: extraction.applicability.matchedPartTokens, source: doc.source, sourceUrl: doc.sourceUrl ?? doc.localPath,
          conflicts: verification.conflicts, verifiedFacts: verification.verifiedFacts, pendingFacts: verification.pendingFacts, compiledProfile: verification.compiledProfile,
        }, { cacheDir: options?.dynamicCacheDir });
        if (!up.saved && up.rejectedReason) compWarnings.push(up.rejectedReason);
      }
      if (verification.compiledProfile) newlyVerifiedProfiles.push(verification.compiledProfile);
    } else if (scanMode === 'deep') {
      deepReviewRecommendations.push(`${comp.designator} (${comp.partNumber}): 未能获取到原厂 Datasheet，建议提供本地 PDF 或人工复核外围拓扑。`);
    }

    const rec: DynamicDeviceResolutionRecord = {
      designator: comp.designator, partNumber: comp.partNumber, capabilities: enrichedCap.capabilities, identity,
      cacheHit: false, documentFetched: Boolean(doc),
      ...(doc ? { documentSha256: doc.sha256, documentSource: doc.sourceUrl ?? doc.localPath ?? doc.source } : {}),
      ...(verification ? { verification: { verifiedFactKeys: verification.verifiedFactKeys, pendingFactCount: verification.pendingFacts.length,
        pendingReasons: [...new Set(verification.pendingFacts.flatMap(f => f.verificationReasons))], conflictedFactCount: verification.conflictedFacts.length, conflicts: verification.conflicts } } : {}),
      ...(verification?.compiledProfile ? { compiledProfileId: verification.compiledProfile.profileId } : {}),
      ...(errataHighlights ? { errataHighlights } : {}), warnings: compWarnings, latencyMs: Date.now() - t0,
    };
    warnings.push(...compWarnings); seenQueryKeys.set(dedupeKey, rec); resolutions.push(rec);
  }

  if (externalBudgetExhausted) warnings.push(`本次外网检索总预算 ${externalLookupBudgetMs}ms 已用尽；已停止剩余外网请求，并保留此前已获取的结果。`);
  if (externalLookupTimedOutCount > 0) warnings.push(`本次有 ${externalLookupTimedOutCount} 个外网请求达到单请求超时上限（最多 ${externalRequestTimeoutMs}ms）。`);

  const finalAudit = runEngine([...baseExtras, ...newlyVerifiedProfiles.filter(safeForBoard)]);
  return {
    scanMode, findings: finalAudit.findings, coverage: finalAudit.coverage, resolutions, cacheHitCount, externalQueryCount,
    avgExternalQueryMs: externalQueryCount > 0 ? Math.round(externalLookupElapsedMs / externalQueryCount) : 0,
    externalLookupBudgetMs, externalLookupElapsedMs, externalLookupTimedOutCount,
    externalBudgetExhausted, externalLookupStopped, maxConcurrentExternalRequests,
    warnings: Array.from(new Set(warnings)), deepReviewRecommendations,
  };
}
