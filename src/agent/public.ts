// SPDX-License-Identifier: AGPL-3.0-only
import type { ProjectSnapshot } from '../collector/lcedaCollector.ts';
import type { WorkflowStore } from '../security/approval.ts';
import type { ContextBudgetSummary, StepExecutionRecord } from './context.ts';
import {
  runPlannedAgent,
  type DeterministicReportSummary,
  type ExecutorRunState,
  type PlanCompleteness,
  type PlannedAgentResult,
} from './executor.ts';
import type { UnifiedToolRegistry } from './toolRegistry.ts';

/**
 * Stable read-only programmatic options for the OhmWatch Planned Agent Workflow.
 * Intentionally excludes FixPlan (`explicitFixPlanRequested`), LLM execution (`enableAiReview`),
 * and raw `provider` injection so callers cannot bypass the read-only deterministic audit policy.
 */
export interface ReadOnlyPlannedAgentOptions {
  projectPath: string;
  task: string;
  store?: WorkflowStore;
  registry?: UnifiedToolRegistry;
  allowedRoots?: string[];
  budgetMs?: number;
  stepTimeoutMs?: number;
  maxPlanSteps?: number;
  maxContextBytes?: number;
  signal?: AbortSignal;
  snapshotProvider?: (rootDir: string) => Promise<ProjectSnapshot>;
  onStepCompleted?: (record: Readonly<StepExecutionRecord>) => void;
}

const FORBIDDEN_READONLY_OPTION_KEYS: ReadonlyArray<string> = [
  'explicitFixPlanRequested',
  'enableAiReview',
  'provider',
];

/**
 * Stable programmatic entrypoint for executing the OhmWatch read-only Planned Agent Workflow.
 * Always enforces `explicitFixPlanRequested: false` and `enableAiReview: false`, and delegates
 * strictly through `runPlannedAgent()` -> `PlanValidator` -> `UnifiedToolRegistry` -> `Executor`.
 */
export async function runReadOnlyPlannedAgent(
  options: ReadOnlyPlannedAgentOptions,
): Promise<PlannedAgentResult> {
  if (!options || typeof options !== 'object') {
    throw new Error('Invalid options: expected a ReadOnlyPlannedAgentOptions object.');
  }

  // Runtime fail-closed guard against untrusted callers casting forbidden flags into options
  const rawRecord = options as unknown as Record<string, unknown>;
  for (const forbiddenKey of FORBIDDEN_READONLY_OPTION_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rawRecord, forbiddenKey) && rawRecord[forbiddenKey] !== undefined) {
      throw new Error(
        `Security error [READONLY_PUBLIC_API_VIOLATION]: option "${forbiddenKey}" is forbidden on the read-only Agent API.`,
      );
    }
  }

  const projectPath = typeof options.projectPath === 'string' ? options.projectPath.trim() : '';
  if (!projectPath) {
    throw new Error('Invalid options: "projectPath" must be a non-empty string.');
  }

  const task = typeof options.task === 'string' ? options.task.trim() : '';
  if (!task) {
    throw new Error('Invalid options: "task" must be a non-empty string.');
  }

  return runPlannedAgent({
    projectPath,
    task,
    explicitFixPlanRequested: false,
    enableAiReview: false,
    store: options.store,
    registry: options.registry,
    allowedRoots: options.allowedRoots,
    budgetMs: options.budgetMs,
    stepTimeoutMs: options.stepTimeoutMs,
    maxPlanSteps: options.maxPlanSteps,
    maxContextBytes: options.maxContextBytes,
    signal: options.signal,
    snapshotProvider: options.snapshotProvider,
    onStepCompleted: options.onStepCompleted,
  });
}

export type {
  ContextBudgetSummary,
  DeterministicReportSummary,
  ExecutorRunState,
  PlanCompleteness,
  PlannedAgentResult,
  StepExecutionRecord,
};
