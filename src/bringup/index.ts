// SPDX-License-Identifier: AGPL-3.0-only
// Public isomorphic exports for 3-stage anti-smoke hardware bring-up planning.
// Safe for both Node (CLI / MCP / Vitest) and Browser (Vite UI / Offline HTML).

export {
  buildBringupPlan,
  evaluateBringupMeasurement,
  summarizeBringupProgress,
} from './planner.ts';
export {
  createPadRankerIndex,
  isTestPointComponent,
  rankProbePadsForNet,
  type PadRankOptions,
  type PadRankerIndex,
} from './padRanker.ts';
export { lookupBringupFaultTree } from './faultLookup.ts';
export { renderBringupMarkdown, serializeBringupJson } from './export.ts';
export type {
  BoardBringupPlan,
  BringupBoardStatus,
  BringupCheckItem,
  BringupCheckThresholds,
  BringupCoordinateStatus,
  BringupDerivedRailLike,
  BringupEvaluationResult,
  BringupExportOptions,
  BringupFaultFindingRef,
  BringupFaultMode,
  BringupFaultStep,
  BringupFaultTreeResult,
  BringupFindingLike,
  BringupItemKind,
  BringupMeasurement,
  BringupPadCategory,
  BringupPlan,
  BringupPlanInput,
  BringupPolicyLike,
  BringupPowerOnModelLike,
  BringupPowerTopologyEdge,
  BringupProgressSummary,
  BringupRailSummary,
  BringupSnapshotComponent,
  BringupSnapshotLike,
  BringupSnapshotNet,
  BringupSnapshotPad,
  BringupSnapshotPcbComponent,
  BringupStageId,
  BringupTargetStatus,
  BringupVerdict,
  PadRankResult,
  RankedProbePad,
} from './types.ts';
