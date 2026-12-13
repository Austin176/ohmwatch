// SPDX-License-Identifier: AGPL-3.0-only
import type { AuditFinding } from '../analyzer/rules.ts';
import { extractJsonObject, verifyAndNormalizeSemanticFindings } from '../analyzer/semanticAudit.ts';
import type { ProjectComponent, ProjectNet, ProjectSnapshot } from '../collector/lcedaCollector.ts';
import { matchDatasheetProfile } from '../datasheet/specs.ts';
import type { VerifiedAuditFinding } from '../evidence/schema.ts';
import type { WorkflowStore } from '../security/approval.ts';
import { ControlledLLMGateway } from './controlledGateway.ts';
import { MAX_LLM_INPUT_BYTES, type LlmRequestBudget } from './providerConfig.ts';
import { createLlmProviderFromEnv } from './providerFactory.ts';
import type { LLMProvider } from './providerResponse.ts';

export const DEFAULT_CIRCUIT_PAYLOAD_MAX_BYTES = 22 * 1024;
export const DEFAULT_SEMANTIC_REVIEW_MAX_OUTPUT_TOKENS = 3072;

export interface CircuitReviewProjectionStats {
  readonly payloadBytes: number;
  readonly truncated: boolean;
  readonly includedComponents: number;
  readonly totalComponents: number;
  readonly includedNets: number;
  readonly totalNets: number;
}

export interface CompactCircuitReviewPayload {
  readonly projectName: string;
  readonly netlistSource: string;
  readonly promptTruncated: boolean;
  readonly totalComponentCount: number;
  readonly totalNetCount: number;
  readonly components: ReadonlyArray<Record<string, unknown>>;
  readonly nets: ReadonlyArray<Record<string, unknown>>;
  readonly alreadyDetectedByLayer1: ReadonlyArray<{
    readonly ruleId: string;
    readonly severity: string;
    readonly designators: ReadonlyArray<string>;
    readonly nets: ReadonlyArray<string>;
    readonly title: string;
  }>;
}

const isLikelyActiveOrConnector = (c: ProjectComponent): boolean =>
  /^(U|IC|Q|D|J|USB|CON|LED|SW|Y|X|L|FB|F|T)\d|^U\?/i.test(c.designator) || c.pins.length >= 3;

function projectComponent(c: ProjectComponent): Record<string, unknown> {
  const dsProfile = matchDatasheetProfile(c);
  return {
    designator: c.designator,
    partNumber: c.partNumber,
    pins: c.pins.map((p) => `${p.name}(#${p.number})->${p.net || 'OPEN'}`),
    ...(c.value && c.value !== c.partNumber ? { value: c.value } : {}),
    ...(c.footprint ? { footprint: c.footprint } : {}),
    ...(c.supplyVoltage ? { supplyVoltage: c.supplyVoltage } : {}),
    ...(c.ratedVoltage ? { ratedVoltage: c.ratedVoltage } : {}),
    ...(dsProfile?.summary ? { datasheetNotes: dsProfile.summary.slice(0, 160) } : {}),
    ...(c.description ? { description: c.description.slice(0, 140) } : {}),
  };
}

const projectNet = (n: ProjectNet): Record<string, unknown> => ({
  name: n.name,
  connections: n.pins.map((p) => `${p.designator}.${p.pinName}(#${p.pinNumber})`),
});

export function buildCompactCircuitReviewPayload(
  snapshot: ProjectSnapshot,
  deterministicFindings: ReadonlyArray<AuditFinding>,
  maxPayloadBytes: number = DEFAULT_CIRCUIT_PAYLOAD_MAX_BYTES,
): { readonly payload: CompactCircuitReviewPayload; readonly stats: CircuitReviewProjectionStats } {
  const ceiling = Math.min(Math.max(2048, Math.floor(maxPayloadBytes)), MAX_LLM_INPUT_BYTES - 8192);
  const orderedComponents = [...snapshot.components.filter(isLikelyActiveOrConnector), ...snapshot.components.filter((c) => !isLikelyActiveOrConnector(c))];
  const orderedNets = [...snapshot.nets.filter((n) => n.pins.length >= 2), ...snapshot.nets.filter((n) => n.pins.length < 2)];
  const alreadyDetectedByLayer1 = deterministicFindings.slice(0, 40).map((f) => ({
    ruleId: f.ruleId, severity: f.severity, designators: f.designators, nets: f.nets, title: f.title.slice(0, 120),
  }));

  const components: Record<string, unknown>[] = [];
  const nets: Record<string, unknown>[] = [];
  const makePayload = (promptTruncated: boolean): CompactCircuitReviewPayload => ({
    projectName: snapshot.projectName, netlistSource: snapshot.netlistSource, promptTruncated,
    totalComponentCount: snapshot.components.length, totalNetCount: snapshot.nets.length,
    components, nets, alreadyDetectedByLayer1,
  });
  const measure = () => Buffer.byteLength(JSON.stringify(makePayload(true)), 'utf-8');

  let truncated = deterministicFindings.length > 40;
  const fill = <T>(items: T[], startIdx: number, target: Record<string, unknown>[], project: (x: T) => Record<string, unknown>, limit: number): void => {
    for (let i = startIdx; i < items.length; i++) {
      target.push(project(items[i]));
      if (measure() > limit) { target.pop(); truncated = true; break; }
    }
  };
  fill(orderedComponents, 0, components, projectComponent, Math.floor(ceiling * 0.65));
  fill(orderedNets, 0, nets, projectNet, ceiling);
  if (components.length < orderedComponents.length) fill(orderedComponents, components.length, components, projectComponent, ceiling);

  const finalTruncated = truncated || components.length < snapshot.components.length || nets.length < snapshot.nets.length;
  const payload = makePayload(finalTruncated);
  return {
    payload,
    stats: {
      payloadBytes: Buffer.byteLength(JSON.stringify(payload), 'utf-8'),
      truncated: finalTruncated,
      includedComponents: components.length, totalComponents: snapshot.components.length,
      includedNets: nets.length, totalNets: snapshot.nets.length,
    },
  };
}

export interface ControlledSemanticReviewOptions {
  readonly enableAiReview?: boolean;
  readonly snapshot: ProjectSnapshot;
  readonly deterministicFindings: ReadonlyArray<AuditFinding>;
  readonly store?: WorkflowStore;
  readonly runId?: string;
  readonly provider?: LLMProvider | (() => LLMProvider);
  readonly budget?: Partial<LlmRequestBudget>;
  readonly maxPayloadBytes?: number;
  readonly abortSignal?: AbortSignal;
}

export interface ControlledSemanticReviewResult {
  readonly executed: boolean;
  readonly skippedReason?: 'AI_REVIEW_DISABLED';
  readonly project: { readonly name: string; readonly componentCount: number; readonly netCount: number; readonly netlistSource: string };
  readonly projection: CircuitReviewProjectionStats;
  readonly deterministic: { readonly count: number; readonly findings: ReadonlyArray<AuditFinding> };
  readonly gateway?: {
    readonly runId: string; readonly requestId: string; readonly providerId: string; readonly model: string;
    readonly summary: string; readonly finishReason: string; readonly latencyMs: number;
    readonly usage: { readonly inputTokens?: number; readonly outputTokens?: number };
    readonly requestHash: string; readonly responseHash: string; readonly untrustedInputInjectionDetected: boolean;
  };
  readonly semantic: {
    readonly rawCandidateCount: number; readonly acceptedCount: number; readonly hallucinationDroppedCount: number;
    readonly unrelatedNetDroppedCount: number; readonly duplicateDroppedCount: number;
    readonly verifiedFindings: ReadonlyArray<VerifiedAuditFinding>; readonly parseError?: string;
  };
}

export async function runControlledSemanticReview(options: ControlledSemanticReviewOptions): Promise<ControlledSemanticReviewResult> {
  const { payload, stats } = buildCompactCircuitReviewPayload(options.snapshot, options.deterministicFindings, options.maxPayloadBytes);
  const baseProject = {
    name: options.snapshot.projectName, componentCount: options.snapshot.components.length,
    netCount: options.snapshot.nets.length, netlistSource: options.snapshot.netlistSource,
  };
  const deterministic = { count: options.deterministicFindings.length, findings: options.deterministicFindings };
  const skipped = (): ControlledSemanticReviewResult => ({
    executed: false, skippedReason: 'AI_REVIEW_DISABLED', project: baseProject, projection: stats, deterministic,
    semantic: { rawCandidateCount: 0, acceptedCount: 0, hallucinationDroppedCount: 0, unrelatedNetDroppedCount: 0, duplicateDroppedCount: 0, verifiedFindings: [] },
  });

  if (options.enableAiReview !== true) return skipped();

  const maxOutputTokens = options.budget?.maxOutputTokens ?? DEFAULT_SEMANTIC_REVIEW_MAX_OUTPUT_TOKENS;
  const timeoutMs = options.budget?.timeoutMs ?? 45_000;
  const gateway = new ControlledLLMGateway({
    enableAiReview: true,
    store: options.store,
    provider: options.provider ?? (() => createLlmProviderFromEnv(process.env, undefined, { maxOutputTokens, timeoutMs })),
    budget: { maxInputBytes: MAX_LLM_INPUT_BYTES, maxInputTokens: 16384, maxOutputTokens, timeoutMs, totalReviewMs: 60_000, ...options.budget },
  });

  const gwResult = await gateway.invoke({
    runId: options.runId?.trim() || `llmrev_${Date.now().toString(36)}`,
    taskLabel: 'CIRCUIT_SEMANTIC_REVIEW',
    untrustedData: payload as unknown as Record<string, unknown>,
    maxOutputTokens,
    abortSignal: options.abortSignal,
  });
  if (!gwResult.executed || !gwResult.output) return skipped();

  const out = gwResult.output;
  let parseError: string | undefined;
  let verified = { findings: [] as VerifiedAuditFinding[], hallucinationDroppedCount: 0, unrelatedNetDroppedCount: 0, duplicateDroppedCount: 0, rawItemCount: 0 };
  try {
    verified = verifyAndNormalizeSemanticFindings(extractJsonObject(out.payload.content), options.snapshot, [...options.deterministicFindings]);
  } catch (err) {
    parseError = err instanceof Error ? err.message : String(err);
  }

  return {
    executed: true, project: baseProject, projection: stats, deterministic,
    gateway: {
      runId: out.runId, requestId: out.requestId, providerId: out.providerId, model: out.model,
      summary: out.payload.summary, finishReason: out.finishReason, latencyMs: out.latencyMs, usage: out.usage,
      requestHash: out.requestHash, responseHash: out.responseHash, untrustedInputInjectionDetected: out.untrustedInputInjectionDetected,
    },
    semantic: {
      rawCandidateCount: verified.rawItemCount, acceptedCount: verified.findings.length,
      hallucinationDroppedCount: verified.hallucinationDroppedCount, unrelatedNetDroppedCount: verified.unrelatedNetDroppedCount,
      duplicateDroppedCount: verified.duplicateDroppedCount, verifiedFindings: verified.findings,
      ...(parseError ? { parseError } : {}),
    },
  };
}
