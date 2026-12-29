// SPDX-License-Identifier: AGPL-3.0-only
import type { ReviewStage } from '../analyzer/ruleContract.ts';
import type { WorkflowStore } from '../security/approval.ts';

export type Batch2McpToolName =
  | 'ohmwatch_fab_readiness_summary'
  | 'ohmwatch_build_diagnostic_brief'
  | 'ohmwatch_focus_desktop_target'
  | 'ohmwatch_diff_revisions'
  | 'ohmwatch_bom_costdown'
  | 'ohmwatch_whatif_preview'
  | 'ohmwatch_bringup_plan';

export type Batch2AdapterToolName =
  | 'ohmwatch_bom_costdown'
  | 'ohmwatch_whatif_preview'
  | 'ohmwatch_bringup_plan';

export interface McpNotAvailableResult {
  readonly status: 'NOT_AVAILABLE';
  readonly tool: Batch2AdapterToolName;
  readonly capability: string;
  readonly reason: string;
  readonly hint: string;
  readonly readonly: true;
}

export interface DiffRevisionsRequest {
  readonly basePath: string;
  readonly headPath: string;
  readonly offline?: boolean;
  readonly policyPath?: string;
  readonly stages?: readonly ReviewStage[];
  readonly includeMarkdown?: boolean;
}

export interface BomCostdownRequest {
  readonly scanId?: string;
  readonly projectPath?: string;
  readonly targetUnitPriceCny?: number;
  readonly preferBasicParts?: boolean;
  readonly preferLocalStock?: boolean;
  readonly maxAlternativesPerPart?: number;
  readonly offline?: boolean;
}

export interface WhatIfChangeSpec {
  readonly designator: string;
  readonly field: 'value' | 'ratedVoltage' | 'partNumber' | 'footprint' | 'dnp' | 'net';
  readonly before?: string;
  readonly after: string;
  readonly pin?: string;
}

export interface WhatIfPreviewRequest {
  readonly scanId?: string;
  readonly projectPath?: string;
  readonly changes: readonly WhatIfChangeSpec[];
  readonly stages?: readonly ReviewStage[];
  readonly offline?: boolean;
}

export interface BringupPlanRequest {
  readonly scanId?: string;
  readonly projectPath?: string;
  readonly includeVoltageChecks?: boolean;
  readonly includeCurrentLimits?: boolean;
  readonly includeProtocolProbes?: boolean;
  readonly includeMarkdown?: boolean;
  readonly offline?: boolean;
}

export interface McpReadonlyAdapterContext {
  readonly store: WorkflowStore;
  readonly toolVersion: string;
  readonly allowedRoots?: readonly string[];
  readonly authorizedProjectId?: string;
  readonly authorizedProjectPath?: string;
}

export type BomCostdownAdapter = (
  request: BomCostdownRequest,
  ctx: McpReadonlyAdapterContext,
) => Promise<Record<string, unknown>>;

export type WhatIfPreviewAdapter = (
  request: WhatIfPreviewRequest,
  ctx: McpReadonlyAdapterContext,
) => Promise<Record<string, unknown>>;

export type BringupPlanAdapter = (
  request: BringupPlanRequest,
  ctx: McpReadonlyAdapterContext,
) => Promise<Record<string, unknown>>;

export interface Batch2ReadonlyAdapters {
  readonly bomCostdown?: BomCostdownAdapter;
  readonly whatIfPreview?: WhatIfPreviewAdapter;
  readonly bringupPlan?: BringupPlanAdapter;
}

const registeredAdapters: {
  bomCostdown?: BomCostdownAdapter;
  whatIfPreview?: WhatIfPreviewAdapter;
  bringupPlan?: BringupPlanAdapter;
} = {};

/**
 * Registers optional read-only 2A/2B domain adapters so they plug into MCP
 * without modifying src/mcp/server.ts or src/mcp/ext.ts during integration.
 */
export function registerBatch2ReadonlyAdapters(adapters: Partial<Batch2ReadonlyAdapters>): void {
  if ('bomCostdown' in adapters) registeredAdapters.bomCostdown = adapters.bomCostdown;
  if ('whatIfPreview' in adapters) registeredAdapters.whatIfPreview = adapters.whatIfPreview;
  if ('bringupPlan' in adapters) registeredAdapters.bringupPlan = adapters.bringupPlan;
}

export function clearBatch2ReadonlyAdapters(): void {
  registeredAdapters.bomCostdown = undefined;
  registeredAdapters.whatIfPreview = undefined;
  registeredAdapters.bringupPlan = undefined;
}

export function getBatch2ReadonlyAdapters(
  overrides?: Partial<Batch2ReadonlyAdapters>,
): Batch2ReadonlyAdapters {
  if (!overrides) {
    return {
      bomCostdown: registeredAdapters.bomCostdown,
      whatIfPreview: registeredAdapters.whatIfPreview,
      bringupPlan: registeredAdapters.bringupPlan,
    };
  }
  return {
    bomCostdown: 'bomCostdown' in overrides ? overrides.bomCostdown : registeredAdapters.bomCostdown,
    whatIfPreview: 'whatIfPreview' in overrides ? overrides.whatIfPreview : registeredAdapters.whatIfPreview,
    bringupPlan: 'bringupPlan' in overrides ? overrides.bringupPlan : registeredAdapters.bringupPlan,
  };
}

export function createNotAvailableResult(
  tool: Batch2AdapterToolName,
  capability: string,
  hint: string,
): McpNotAvailableResult {
  return Object.freeze({
    status: 'NOT_AVAILABLE',
    tool,
    capability,
    reason: `Read-only capability "${capability}" is not bound in this OhmWatch runtime.`,
    hint,
    readonly: true,
  });
}
