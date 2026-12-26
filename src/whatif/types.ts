// SPDX-License-Identifier: AGPL-3.0-only
import type { CheckConclusion } from '../analyzer/ruleContract.ts';
import type { DeterministicAuditOptions, Severity } from '../analyzer/types.ts';
import type { BoardPolicy } from '../policy/boardPolicy.ts';

export type WhatIfMutation =
  | {
      readonly kind: 'change_value';
      readonly designator: string;
      readonly newValue: string;
      readonly newRatedVoltage?: string;
      readonly newTolerance?: string;
    }
  | {
      readonly kind: 'set_dnp';
      readonly designator: string;
      /** Defaults to true (mark component DNP / unpopulated). */
      readonly dnp?: boolean;
    };

export type WhatIfDnpRole =
  | 'fuse'
  | 'series_resistor'
  | 'led'
  | 'decoupling_capacitor'
  | 'spare_connector'
  | 'unknown';

export type WhatIfRiskDelta = 'IMPROVED' | 'UNCHANGED' | 'DEGRADED' | 'UNKNOWN';

export type OperatingPointKind =
  | 'voltage_divider'
  | 'led_current'
  | 'ldo_thermal'
  | 'rc_reset'
  | 'power_tree_continuity'
  | 'decoupling_budget'
  | 'spare_interface_dnp';

export interface WhatIfPreviewRequest {
  readonly mutations: readonly WhatIfMutation[];
  readonly scenarioLabel?: string;
}

export interface WhatIfPreviewOptions {
  readonly policy?: BoardPolicy;
  readonly auditOptions?: Omit<DeterministicAuditOptions, 'policy'>;
  /** Ambient temperature in Celsius for LDO thermal estimate (default 25°C). */
  readonly ambientTempC?: number;
  /** Optional explicit LED forward voltage (V) keyed by designator (e.g. { LED1: 2.0 }). */
  readonly ledVfByDesignatorV?: Readonly<Record<string, number>>;
  /** Optional default LED forward voltage (V) when per-designator Vf is not specified. */
  readonly defaultLedVfV?: number;
  /** Optional explicit LDO load current (A) keyed by LDO designator. */
  readonly ldoLoadCurrentByDesignatorA?: Readonly<Record<string, number>>;
  /** Optional explicit LDO thermal resistance RθJA (°C/W) keyed by LDO designator. */
  readonly ldoRThetaJaByDesignator?: Readonly<Record<string, number>>;
  /** Optional explicit feedback reference voltage Vref (V) keyed by regulator designator. */
  readonly vrefByDesignatorV?: Readonly<Record<string, number>>;
  /** Run SCH deterministic audit before/after to surface finding deltas (default true). */
  readonly runDeterministicAudit?: boolean;
}

export interface AppliedMutationRecord {
  readonly mutation: WhatIfMutation;
  readonly applied: boolean;
  readonly status: CheckConclusion;
  readonly designator: string;
  readonly dnpRole?: WhatIfDnpRole;
  readonly beforeValue?: string;
  readonly afterValue?: string;
  readonly beforePopulated?: boolean;
  readonly afterPopulated?: boolean;
  readonly affectedNets: readonly string[];
  readonly note: string;
}

export interface OperatingPointSnapshot {
  readonly status: CheckConclusion;
  readonly value: number | null;
  readonly unit?: string;
  readonly summary: string;
  readonly details?: Readonly<Record<string, number | string | boolean | null>>;
}

export interface OperatingPointComparison {
  readonly kind: OperatingPointKind;
  readonly label: string;
  readonly designators: readonly string[];
  readonly nets: readonly string[];
  readonly before: OperatingPointSnapshot;
  readonly after: OperatingPointSnapshot;
  readonly delta: {
    readonly numericDelta: number | null;
    readonly percentDelta: number | null;
    readonly unit?: string;
    readonly summary: string;
  };
  readonly riskDelta: WhatIfRiskDelta;
  readonly assumptions?: string;
}

export interface AffectedPathSummary {
  readonly kind: 'power_rail' | 'divider' | 'led_branch' | 'rc_reset' | 'decoupling' | 'interface' | 'signal';
  readonly nets: readonly string[];
  readonly components: readonly string[];
  readonly impact: string;
}

export interface AuditFindingSummary {
  readonly ruleId: string;
  readonly severity: Severity;
  readonly conclusion: CheckConclusion;
  readonly title: string;
  readonly designators: readonly string[];
  readonly nets: readonly string[];
}

export interface WhatIfAuditDiff {
  readonly executed: boolean;
  readonly addedFindings: readonly AuditFindingSummary[];
  readonly resolvedFindings: readonly AuditFindingSummary[];
  readonly unchangedCount: number;
}

export interface WhatIfInvariants {
  readonly readOnly: true;
  readonly originalSnapshotUnchanged: boolean;
  readonly originalSourceHashBefore: string | null;
  readonly originalSourceHashAfter: string | null;
  readonly sourceHashUnchanged: boolean;
  readonly beforeSnapshotDigest: string;
  readonly afterSnapshotDigest: string;
}

export interface WhatIfRiskSummary {
  readonly overallRiskDelta: WhatIfRiskDelta;
  readonly beforeConclusion: CheckConclusion;
  readonly afterConclusion: CheckConclusion;
  readonly degradedItems: readonly string[];
  readonly improvedItems: readonly string[];
  readonly unknownItems: readonly string[];
  readonly summary: string;
}

export interface WhatIfPreviewResult {
  readonly projectName: string;
  readonly scenarioLabel?: string;
  readonly appliedMutations: readonly AppliedMutationRecord[];
  readonly affectedNets: readonly string[];
  readonly affectedComponents: readonly string[];
  readonly affectedPaths: readonly AffectedPathSummary[];
  readonly operatingPoints: readonly OperatingPointComparison[];
  readonly auditDiff: WhatIfAuditDiff;
  readonly riskSummary: WhatIfRiskSummary;
  readonly invariants: WhatIfInvariants;
}
