// SPDX-License-Identifier: AGPL-3.0-only
export {
  extractDatasheetFactsWithAiAssistance,
  type AiDatasheetUnderstandingResult,
} from './aiDatasheetUnderstanding.ts';
export {
  analyzeBoardIntentWithAi,
  buildDeterministicBoardUnderstanding,
  type BoardFunctionalModule,
  type BoardFunctionalUnderstanding,
  type BoardOperatingState,
  type FunctionalModuleKind,
  type IntentFactProvenance,
  type ModuleDependency,
  type UserIntentOverride,
} from './boardIntent.ts';
export {
  aggregateMissingOperatingConditions,
  diagnoseHardwareSymptom,
  runDualEngineHardwareReview,
  type DualEngineReviewOptions,
  type DualEngineReviewResult,
  type DualEngineScanMode,
} from './dualEngineReview.ts';
export {
  buildCompactInvestigationHints,
  buildInvestigationPacket,
  renderInvestigationPacketMarkdown,
  type CitedComponentContext,
  type ConnectionAnomalyLead,
  type CrossReviewTargetItem,
  type DividerOrThermalLead,
  type InvestigationPacket,
  type RecommendedToolCall,
  type UncoveredIcLead,
} from './investigationPacket.ts';
export { verifyAiCandidateFinding } from './findingVerifier.ts';
export {
  HardwareAnalysisToolset,
  READ_ONLY_HARDWARE_TOOL_CATALOG,
  type HardwareToolsetOptions,
  type ReadOnlyHardwareToolName,
} from './hardwareTools.ts';
export type {
  AiCandidateFinding,
  AiFindingVerificationStatus,
  AiFixOption,
  AiToolCallRecord,
  DeterministicCrossReviewNote,
  HardwareDebugDiagnosisResult,
  HardwareFaultTreeCandidate,
  MissingConditionPromptItem,
  OperatingStateProvenance,
  VerifiedAiFinding,
} from './reviewTypes.ts';
