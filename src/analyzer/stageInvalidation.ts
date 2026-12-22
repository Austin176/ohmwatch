// SPDX-License-Identifier: AGPL-3.0-only
import { GERBER_PARSER_VERSION } from '../gerber/gerberParser.ts';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { BoardPolicy } from '../policy/boardPolicy.ts';
import { ALL_REVIEW_STAGES, getRulesVersionDigest, type ReviewStage } from './ruleContract.ts';

export interface StageDependencyHashes {
  schHash: string;
  pcbHash: string;
  gbrHash: string;
  policyHash: string;
  processHash: string;
  rulesVersionHash: string;
  combinedHash: string;
}

export interface StageInvalidationResult {
  invalidatedStages: ReviewStage[];
  validStages: ReviewStage[];
  reasons: Record<ReviewStage, string[]>;
  isAnyStale: boolean;
}

const SCH_EXTS = new Set(['.esch2', '.esch', '.esym', '.eprj3', '.ecfg']);
const PCB_EXTS = new Set(['.epcb2', '.epcb', '.efoo', '.epan2']);
const GBR_EXTS = new Set(['.gbr', '.ger', '.gtl', '.gbl', '.gts', '.gbs', '.gto', '.gbo', '.gko', '.gm1', '.g1', '.g2', '.g3', '.g4', '.gtp', '.gbp', '.drl', '.xln', '.exc']);
const SAFE_ASCII_STR_RE = /^[\x20-\x21\x23-\x5B\x5D-\x7E]*$/;
const quoteStr = (s: string): string => (SAFE_ASCII_STR_RE.test(s) ? `"${s}"` : JSON.stringify(s));
const quotedKeyCache = new Map<string, string>();
function quoteKey(k: string): string {
  let q = quotedKeyCache.get(k);
  if (q === undefined) { q = `${quoteStr(k)}:`; if (quotedKeyCache.size < 4096) quotedKeyCache.set(k, q); }
  return q;
}

export function sha256Canonical(value: unknown): string {
  const hash = createHash('sha256');
  let buf = '';
  const flush = () => { if (buf.length > 0) { hash.update(buf, 'utf-8'); buf = ''; } };
  const write = (v: unknown): void => {
    if (v === null) buf += 'null';
    else {
      const t = typeof v;
      if (t === 'number') buf += Number.isFinite(v as number) ? String(v) : 'null';
      else if (t === 'boolean') buf += v ? 'true' : 'false';
      else if (t === 'string') buf += quoteStr(v as string);
      else if (t !== 'object') buf += 'null';
      else if (Array.isArray(v)) {
        buf += '[';
        for (let i = 0; i < v.length; i++) { if (i > 0) buf += ','; write(v[i]); }
        buf += ']';
      } else {
        const obj = v as Record<string, unknown>;
        const keys = Object.keys(obj);
        let sorted = true;
        for (let i = 1; i < keys.length; i++) if (keys[i - 1] > keys[i]) { sorted = false; break; }
        if (!sorted) keys.sort();
        buf += '{';
        let first = true;
        for (let i = 0; i < keys.length; i++) {
          const val = obj[keys[i]];
          if (val === undefined) continue;
          if (!first) buf += ',';
          first = false;
          buf += quoteKey(keys[i]);
          write(val);
        }
        buf += '}';
      }
    }
    if (buf.length >= 65536) flush();
  };
  write(value);
  flush();
  return hash.digest('hex');
}

function hashFileList(rootDir: string, absFiles: string[]): string {
  if (absFiles.length === 0) return 'NONE';
  const normalized = absFiles.map((abs) => ({ abs, rel: relative(rootDir, abs).split(sep).join('/') })).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const hash = createHash('sha256');
  for (const f of normalized) {
    const buf = readFileSync(f.abs);
    hash.update(f.rel, 'utf-8').update('\0').update(String(buf.byteLength), 'utf-8').update('\0').update(buf).update('\0');
  }
  return hash.digest('hex');
}

function walkRegularFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else if (st.isFile()) out.push(full);
    }
  };
  walk(rootDir);
  return out;
}

function classifyProjectFile(rootDir: string, absPath: string): 'SCH' | 'PCB' | 'GBR' | 'OTHER' {
  const rel = relative(rootDir, absPath).split(sep).join('/').toLowerCase();
  const ext = extname(absPath).toLowerCase();
  if (GBR_EXTS.has(ext) || /(?:^|\/)(?:gerber|gerbers|cam)\//.test(rel)) return 'GBR';
  if (PCB_EXTS.has(ext)) return 'PCB';
  if (SCH_EXTS.has(ext)) return 'SCH';
  return 'OTHER';
}

const hashSnapshotSch = (s: ProjectSnapshot): string => sha256Canonical({
  boards: s.boards?.map(b => [b.boardId, hashSnapshotSch(b)]),
  netlistSource: s.netlistSource, schDocumentState: s.schDocumentState, components: s.components, nets: s.nets,
  nativeDrcExecuted: s.nativeDrcExecuted, schDrcPassed: s.schDrcPassed, schDrcStrictPassed: s.schDrcStrictPassed, schDrcDegraded: s.schDrcDegraded,
  schDrcItems: s.schDrcItems, schRouting: s.schRouting, unannotatedFromSource: s.unannotatedFromSource,
});

function hashSnapshotPcb(s: ProjectSnapshot): string {
  if (s.boards) return sha256Canonical(s.boards.map(b => [b.boardId, hashSnapshotPcb(b)]));
  if (s.pcbDrcState === 'empty' && !s.pcbPadDrills?.length && !s.pcbDrillIssues?.length && !s.pcbDrcApiFailures?.length && !s.pcbRoundCutouts?.length && !s.pcbRouting?.hasRouting && s.pcbDrcItems.length === 0 && !s.pcbStackup &&
      !s.pcbCopperAreas?.length && !s.pcbPads?.length && !s.pcbVias?.length && !s.pcbComponents?.length && !s.pcbTraceSegments?.length) return 'NONE';
  return sha256Canonical({
    pcbDrcState: s.pcbDrcState, pcbDrcApiFailures: s.pcbDrcApiFailures, pcbDrcItems: s.pcbDrcItems, pcbRouting: s.pcbRouting,
    pcbStackup: s.pcbStackup, pcbCopperAreas: s.pcbCopperAreas, pcbPads: s.pcbPads, pcbVias: s.pcbVias,
    pcbComponents: s.pcbComponents, pcbRoundCutouts: s.pcbRoundCutouts, pcbDrillIssues: s.pcbDrillIssues, pcbPadDrills: s.pcbPadDrills, pcbTraceSegments: s.pcbTraceSegments,
  });
}

function hashSnapshotGbr(s: ProjectSnapshot): string {
  const data = s.gerberData;
  if (!data) return 'NONE';
  const pkg = data.packageData as { sourceSha256?: string } | undefined;
  // Importer digests cover the actual attachment, independent of its containing directory.
  return pkg?.sourceSha256 || sha256Canonical(data);
}

export function computeProjectStageHashes(params: {
  projectPath?: string; snapshot?: ProjectSnapshot; policy?: BoardPolicy; disabledRuleIds?: readonly string[];
}): StageDependencyHashes {
  let schHash = 'NONE', pcbHash = 'NONE', gbrHash = 'NONE';
  const projectPath = params.projectPath ? resolve(params.projectPath) : undefined;
  if (params.snapshot?.sourceProvenance?.format === 'gerber') {
    gbrHash = hashSnapshotGbr(params.snapshot);
  } else if (projectPath && existsSync(projectPath) && lstatSync(projectPath).isDirectory()) {
    const schFiles: string[] = [], pcbFiles: string[] = [], gbrFiles: string[] = [];
    for (const f of walkRegularFiles(projectPath)) {
      const k = classifyProjectFile(projectPath, f);
      if (k === 'SCH') schFiles.push(f); else if (k === 'PCB') pcbFiles.push(f); else if (k === 'GBR') gbrFiles.push(f);
    }
    schHash = schFiles.length > 0 ? hashFileList(projectPath, schFiles) : params.snapshot ? hashSnapshotSch(params.snapshot) : 'NONE';
    pcbHash = pcbFiles.length > 0 ? hashFileList(projectPath, pcbFiles) : params.snapshot ? hashSnapshotPcb(params.snapshot) : 'NONE';
    gbrHash = params.snapshot ? hashSnapshotGbr(params.snapshot) : hashFileList(projectPath, gbrFiles);
  } else if (params.snapshot) {
    schHash = hashSnapshotSch(params.snapshot);
    pcbHash = hashSnapshotPcb(params.snapshot);
    gbrHash = hashSnapshotGbr(params.snapshot);
  } else if (projectPath && existsSync(projectPath) && lstatSync(projectPath).isFile()) {
    const fileHash = createHash('sha256').update(readFileSync(projectPath)).digest('hex');
    schHash = fileHash; pcbHash = fileHash;
  }

  // Registered CAM contacts also depend on the board's vias and filled pours.
  if (gbrHash !== 'NONE' && params.snapshot?.pcbCopperAreas?.length && params.snapshot.pcbVias?.length)
    gbrHash = sha256Canonical({ gbrHash, pcbHash, geometry: hashSnapshotPcb(params.snapshot) });
  const policyHash = params.policy ? sha256Canonical(params.policy) : 'DEFAULT';
  const processHash = sha256Canonical({
    pcbLayers: params.policy?.operatingConditions?.pcbLayers, pcbCopperOz: params.policy?.operatingConditions?.pcbCopperOz,
    ambientTempC: params.policy?.operatingConditions?.ambientTempC, capDeratingFactor: params.policy?.rules.capDeratingFactor,
    fabProfileId: params.snapshot?.gerberData?.fabProfileId ?? 'NONE', parserVersion: GERBER_PARSER_VERSION,
  });
  const rulesVersionHash = getRulesVersionDigest(params.disabledRuleIds);
  const combinedHash = sha256Canonical({ schHash, pcbHash, gbrHash, policyHash, processHash, rulesVersionHash });
  return { schHash, pcbHash, gbrHash, policyHash, processHash, rulesVersionHash, combinedHash };
}

export function computeStageInvalidation(previous: StageDependencyHashes, current: StageDependencyHashes): StageInvalidationResult {
  const reasons: Record<ReviewStage, string[]> = { SCH: [], PCB: [], GBR: [], SYNC: [] };
  if (previous.schHash !== current.schHash) { reasons.SCH.push('SCH_SOURCE_CHANGED'); reasons.SYNC.push('SCH_SOURCE_CHANGED'); }
  if (previous.pcbHash !== current.pcbHash) { reasons.PCB.push('PCB_SOURCE_CHANGED'); reasons.SYNC.push('PCB_SOURCE_CHANGED'); }
  if (previous.gbrHash !== current.gbrHash) { reasons.GBR.push('GBR_SOURCE_CHANGED'); reasons.SYNC.push('GBR_SOURCE_CHANGED'); }
  if (previous.policyHash !== current.policyHash) for (const s of ALL_REVIEW_STAGES) reasons[s].push('POLICY_OR_CONDITIONS_CHANGED');
  if (previous.processHash !== current.processHash) for (const s of ALL_REVIEW_STAGES) reasons[s].push('PROCESS_SPEC_CHANGED');
  if (previous.rulesVersionHash !== current.rulesVersionHash) for (const s of ALL_REVIEW_STAGES) reasons[s].push('RULESET_CHANGED');
  const invalidatedStages = ALL_REVIEW_STAGES.filter((s) => reasons[s].length > 0);
  const validStages = ALL_REVIEW_STAGES.filter((s) => reasons[s].length === 0);
  return { invalidatedStages, validStages, reasons, isAnyStale: invalidatedStages.length > 0 };
}

const normalizeProjectKey = (p: string): string => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));

export function evaluateCacheStageStaleness(params: {
  cachedProjectPath: string; currentProjectPath: string; cachedHashes?: StageDependencyHashes; currentHashes: StageDependencyHashes;
}): StageInvalidationResult {
  const allInvalid = (reason: string): StageInvalidationResult => ({
    invalidatedStages: [...ALL_REVIEW_STAGES], validStages: [],
    reasons: { SCH: [reason], PCB: [reason], GBR: [reason], SYNC: [reason] }, isAnyStale: true,
  });
  if (normalizeProjectKey(params.cachedProjectPath) !== normalizeProjectKey(params.currentProjectPath)) return allInvalid('PROJECT_PATH_MISMATCH');
  if (!params.cachedHashes) return allInvalid('MISSING_STAGE_HASHES');
  return computeStageInvalidation(params.cachedHashes, params.currentHashes);
}
